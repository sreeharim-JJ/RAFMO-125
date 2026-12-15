/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 * 
 * *********************************************************************************************************************************
 *
 * Rafmoh Bullion NS IN
 *
 * RAFMO-125 : Item Receipt – Transfer to Inspection and Quality Record Creation Automation
 *
 * *********************************************************************************************************************************
 *
 * Author : Jobin and Jismi
 *
 * Date Created : 2-December-2026
 *
 * COPYRIGHT © 2026 Jobin & Jismi IT Services LLP.
 * All rights reserved. This script is a proprietary product of Jobin & Jismi IT Services LLP and is protected by copyright
 * law and international treaties. Unauthorized reproduction or distribution of this script, or any portion of it,
 * may result in severe civil and criminal penalties and will be prosecuted to the maximum extent possible under law.
 *
 * Description : Common library for the Item Receipt Transfer to Inspection process, shared by the User Event, Suitelet and Client scripts.
 *               Holds the configuration (record, field and list IDs), authorization checks and the transfer status
 *               lock (Pending / Processing / Transferred / Failed / Not Required). Reads the received lines of an
 *               Item Receipt (lot, bin, inventory status) and groups them by destination using the Class Routing record
 *               (custbody_jj_po_item_class -> Class Route: Transfer, Destination Location, Destination Bin, Inventory Status, QC Required). Validates routing and
 *               on-hand stock, then creates the standard Inventory Transfer, the IR-QA record and one QC record per
 *               Item + Lot + IR line. Every step first checks whether its record already exists, so a failed run can be
 *               repeated without creating duplicates. Provides the preview data for the Suitelet and the admin reset of a
 *               stuck Processing status.
 * REVISION HISTORY :
 *
 * @version 1.0 RAFMO-125 : 2-December-2026 : Created the initial build by JJ0494
 * *********************************************************************************************************************************
 */
define(['N/record', 'N/search', 'N/runtime', 'N/log'], (record, search, runtime, log) => {
 
  // ---------- CONFIG (confirm every internal ID against your account) ----------
  const REC = { IRQA: 'customrecord_jj_irqa', QC: 'customrecord_jj_irqa_qc', ROUTE: 'customrecord_jj_class_route' };

  // Class Route (customrecord_jj_class_route) fields. Every routing value used by the transfer comes from these fields.
  const RT = {
    CLASS: 'custrecord_jj_rt_class',          // Item Class
    TRANSFER: 'custrecord_jj_rt_transfer',    // Transfer (checkbox)
    DEST_LOC: 'custrecord_jj_rt_dest_loc',    // Destination Location (transfer to location)
    DEST_BIN: 'custrecord_jj_rt_dest_bin',    // Destination Bin (transfer to bin)
    QC_REQ: 'custrecord_jj_rt_qc_req',        // QC required (checkbox)
    INV_STATUS: 'custrecord_jj_loc_inv_status' // Inventory Status set on the transfer (Pre QC)
  };
 
  const F = {
    IR_STATUS: 'custbody_jj_xfer_status', IR_ERROR: 'custbody_jj_xfer_error',
    TX_SRC_IR: 'custbody_jj_src_ir', TX_IRQA: 'custbody_jj_irqa',
    TX_STEP: 'custbody_jj_qa_step', TX_SYS: 'custbody_jj_sys_created',
    IR_IRQA: 'custbody_jj_irqa', // Item Receipt body field (list, IR-QA Core)
    IR_CLASS: 'custbody_jj_po_item_class' // Item Class body field on the Item Receipt / Purchase Order, matched to Class Route
  };
 
  // Internal IDs of custom list values. Custom lists number values 1..n in creation order; verify.
  const XFER = { NOT_REQUIRED: '1', PENDING: '2', PROCESSING: '3', TRANSFERRED: '4', FAILED: '5' };
  // New QC source-line fields (RAFMO-125 requirement update). Confirm these IDs against the account.
  const QC_SRC = {
    PO_LINE: 'custrecord_jj_qc_po_line', PO_LINE_KEY: 'custrecord_jj_qc_po_line_ukey',
    IR_LINE: 'custrecord_jj_qc_ir_line_no', IR_LINE_KEY: 'custrecord_jj_qc_ir_line_ukey'
  };
  // customlist_jj_irqa_core_status and customlist_jj_qc_status: Pending, In Grading, Completed. Verify the internal IDs.
  const IRQA_STATUS = { PENDING: '2', IN_GRADING: '3', COMPLETED: '8' };
  const QC_STATUS = { PENDING: '9', IN_GRADING: '10', COMPLETED: '11' };
  // New IR / PO / Vendor fields on the QC record. Confirm these IDs against the account.
  const QC_HDR = { IR: 'custrecord_jj_qc_ir', PO: 'custrecord_jj_qc_po', VENDOR: 'custrecord_jj_qc_vendor' };
  const QA_STEP = { LOCATION_TRANSFER: '1' };
 
  const MIN_UNITS = 200;
  const QTY_TOL = 0.00001;
 
  // ---------- Errors ----------
  class JJError extends Error {
    /**
     * @param {string} code - Error code, e.g. JJ_NO_CLASS
     * @param {string} message - Error message
     */
    constructor(code, message) {
      super(`[${code}] ${message}`);
      this.name = 'JJError';
      this.code = code;
    }
  }
 
  // ---------- Helpers ----------
  /**
   * @param {*} v - Value to test
   * @returns {boolean} True when the value is true or 'T'
   */
  const isTrue = (v) => v === true || v === 'T';
  /**
   * @param {number|string} n - Number to round
   * @returns {number} The number rounded to 5 decimals (0 when empty)
   */
  const round = (n) => Math.round(Number(n || 0) * 100000) / 100000;
  /**
   * @param {*} s - Text to escape
   * @returns {string} The text with HTML characters escaped
   */
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
 
  /**
   * @returns {void}
   */
  const checkGovernance = () => {
    if (runtime.getCurrentScript().getRemainingUsage() < MIN_UNITS) {
      throw new JJError('JJ_GOVERNANCE', 'Not enough governance left. Run Transfer to Inspection again to continue.');
    }
  };
 
  /**
   * @returns {boolean} True when the current user has the Administrator role
   */
  const isAdmin = () => runtime.getCurrentUser().role === 3;
 
  /**
   * @returns {boolean} True when the current user may run Transfer to Inspection
   */
  const isAuthorized = () => {
    if (isAdmin()) return true;
    const user = runtime.getCurrentUser();
    const allowed = String(runtime.getCurrentScript().getParameter({ name: 'custscript_jj_xfer_roles' }) || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    if (allowed.length) return allowed.includes(String(user.role));
    return user.getPermission({ name: 'TRAN_ITEMRCPT' }) >= runtime.Permission.EDIT;
  };
 
  // ---------- Status ----------
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {{status: string, error: string}} Transfer status value and last error text
   */
  const getStatus = (irId) => {
    const r = search.lookupFields({ type: search.Type.ITEM_RECEIPT, id: irId, columns: [F.IR_STATUS, F.IR_ERROR] });
    const v = r[F.IR_STATUS];
    return { status: v && v.length ? String(v[0].value) : '', error: r[F.IR_ERROR] || '' };
  };
 
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @param {string} status - Transfer status value (see XFER)
   * @param {string} errorText - Error text to store (cut to 4000 characters)
   * @param {string|number} [irqaId] - IR-QA internal ID to store on the receipt
   * @returns {void}
   */
  const setStatus = (irId, status, errorText, irqaId) => {
    const values = { [F.IR_STATUS]: status, [F.IR_ERROR]: String(errorText || '').substring(0, 4000) };
    if (irqaId) values[F.IR_IRQA] = irqaId;
    record.submitFields({
      type: record.Type.ITEM_RECEIPT, id: irId,
      values,
      options: { enableSourcing: false, ignoreMandatoryFields: true }
    });
  };
 
  // Lock: only Pending or Failed can start. Processing blocks a second click.
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {void}
   */
  const acquireLock = (irId) => {
    const { status } = getStatus(irId);
    if (status === XFER.PROCESSING) throw new JJError('JJ_XFER_BUSY', 'The transfer is already being processed.');
    if (status === XFER.TRANSFERRED) throw new JJError('JJ_XFER_DONE', 'This receipt is already transferred.');
    if (status !== XFER.PENDING && status !== XFER.FAILED) {
      throw new JJError('JJ_XFER_NOT_ELIGIBLE', 'This receipt has no inventory that needs to be transferred.');
    }
    setStatus(irId, XFER.PROCESSING, '');
  };
 
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {void}
   */
  const resetStuck = (irId) => {
    if (!isAdmin()) throw new JJError('JJ_NOT_AUTHORIZED', 'Only an administrator can reset the status.');
    if (getStatus(irId).status !== XFER.PROCESSING) throw new JJError('JJ_XFER_NOT_ELIGIBLE', 'The receipt is not in Processing.');
    setStatus(irId, XFER.FAILED, 'Processing was interrupted and reset by an administrator. Run the transfer again to continue.');
  };
 
  // ---------- Routing ----------
  /**
   * @returns {Object<string, Object>} Active Class Routing rows keyed by Item Class internal ID
   */
  const getRoutes = () => {
    const map = {};
    let rows = 0;
    search.create({
      type: REC.ROUTE,
      filters: [['isinactive', 'is', 'F']],
      columns: [RT.CLASS, RT.TRANSFER, RT.DEST_LOC, RT.DEST_BIN, RT.QC_REQ, RT.INV_STATUS]
    }).run().each((r) => {
      rows++;
      const key = String(r.getValue(RT.CLASS) || '');
      if (map[key]) {
        log.error('Duplicate Class Routing',
          `Class "${r.getText(RT.CLASS)}" has more than one active routing row (ids ${map[key].rowId} and ${r.id}). The last one is used. Keep one row per class.`);
      }
      map[key] = {
        rowId: r.id,
        transfer: isTrue(r.getValue(RT.TRANSFER)),
        destLoc: String(r.getValue(RT.DEST_LOC) || ''),
        destLocText: r.getText(RT.DEST_LOC),
        destBin: String(r.getValue(RT.DEST_BIN) || ''),
        destBinText: r.getText(RT.DEST_BIN),
        invStatus: String(r.getValue(RT.INV_STATUS) || ''),
        invStatusText: r.getText(RT.INV_STATUS),
        qcRequired: isTrue(r.getValue(RT.QC_REQ))
      };
      return true;
    });
    if (!rows) {
      log.error('Class Routing empty',
        'No active Class Routing rows were returned for this role. Check the rows exist and are not inactive, and that the role has View permission on the record (or set the deployment to Execute As Administrator).');
    }
    return map;
  };

  // Location of a bin, so the Class Route destination bin can be checked against the destination location.
  const binLocCache = {};
  /**
   * @param {string|number} binId - Bin internal ID
   * @returns {string} Location internal ID of the bin
   */
  const getBinLocation = (binId) => {
    if (binLocCache[binId] !== undefined) return binLocCache[binId];
    const r = search.lookupFields({ type: search.Type.BIN, id: binId, columns: ['location'] });
    const loc = r.location && r.location.length ? String(r.location[0].value) : (typeof r.location === 'string' ? r.location : '');
    binLocCache[binId] = loc;
    return loc;
  };

  // Reads custbody_jj_po_item_class from the receipt. When it is empty there (for example not sourced on the IR form),
  // it is read from the Created From Purchase Order. Returns { id, text, from }.
  /**
   * @param {*|Array} v - A value or an array of values
   * @returns {*} The first element of an array, or the value itself
   */
  const firstValue = (v) => (Array.isArray(v) ? (v.length ? v[0] : '') : v);
  /**
   * @param {Record} rec - Item Receipt record
   * @returns {{id: string, text: string, from: string}} Item Class and where it was read from
   */
  const getReceiptClass = (rec) => {
    let id = firstValue(rec.getValue({ fieldId: F.IR_CLASS }));
    let text = '';
    if (Array.isArray(rec.getValue({ fieldId: F.IR_CLASS })) && rec.getValue({ fieldId: F.IR_CLASS }).length > 1) {
      throw new JJError('JJ_MULTI_CLASS', 'The Item Receipt has more than one Item Class. Only one class is supported.');
    }
    if (id) {
      try { text = firstValue(rec.getText({ fieldId: F.IR_CLASS })) || ''; } catch (e) { text = ''; }
      return { id: String(id), text: text || String(id), from: 'Item Receipt' };
    }
    const createdFrom = rec.getValue({ fieldId: 'createdfrom' });
    if (!createdFrom) return { id: '', text: '', from: '' };
    const t = search.lookupFields({ type: search.Type.TRANSACTION, id: createdFrom, columns: ['type'] }).type;
    if (!t || !t.length || t[0].value !== 'PurchOrd') return { id: '', text: '', from: '' };
    const po = search.lookupFields({ type: search.Type.PURCHASE_ORDER, id: createdFrom, columns: [F.IR_CLASS] })[F.IR_CLASS];
    if (Array.isArray(po) && po.length > 1) {
      throw new JJError('JJ_MULTI_CLASS', 'The Purchase Order has more than one Item Class. Only one class is supported.');
    }
    const v = Array.isArray(po) ? po[0] : null;
    return v ? { id: String(v.value), text: v.text || String(v.value), from: 'Purchase Order' } : { id: '', text: '', from: '' };
  };

  // Decides Pending / Not required and records WHY, so a "Not required" is never a mystery.
  /**
   * @param {Record} rec - Item Receipt record
   * @returns {Object} Whether a transfer is needed, the reason, and the line / class / route details
   */
  const diagnoseReceipt = (rec) => {
    const out = { needsTransfer: false, reason: '', totalLines: 0, receivedLines: 0, classId: '', classText: '', classFrom: '', routeRow: '' };
    const n = rec.getLineCount({ sublistId: 'item' });
    out.totalLines = n;
    for (let i = 0; i < n; i++) {
      const received = isTrue(rec.getSublistValue({ sublistId: 'item', fieldId: 'itemreceive', line: i }));
      const item = rec.getSublistValue({ sublistId: 'item', fieldId: 'item', line: i });
      if (received && item) out.receivedLines++;
    }
    if (!out.receivedLines) {
      out.reason = `NO_RECEIVED_LINES: none of the ${n} lines has Receive ticked.`;
      return out;
    }

    const cls = getReceiptClass(rec);
    out.classId = cls.id; out.classText = cls.text; out.classFrom = cls.from;
    if (!cls.id) {
      out.reason = `NO_CLASS: ${F.IR_CLASS} is empty on the Item Receipt and its Purchase Order.`;
      return out;
    }
    const route = getRoutes()[cls.id];
    out.routeRow = route ? route.rowId : '';
    if (!route) out.reason = `NO_ROUTE: no active Class Routing row for class "${cls.text}" (id ${cls.id}).`;
    else if (!route.transfer) out.reason = `NO_TRANSFER: Class Routing row ${route.rowId} has Transfer not ticked.`;
    else {
      out.needsTransfer = true;
      out.reason = `Class "${cls.text}" (from ${cls.from}) needs a transfer.`;
    }
    return out;
  };

  // Used by the User Event to decide Pending / Not required
  /**
   * @param {Record} rec - Item Receipt record
   * @returns {boolean} True when the receipt needs a transfer
   */
  const receiptNeedsTransfer = (rec) => {
    const d = diagnoseReceipt(rec);
    log.audit('IR transfer check', JSON.stringify(d).substring(0, 3900));
    return d.needsTransfer;
  };
 
  // ---------- Read receipt ----------
  const lotCache = {};
  /**
   * @param {string|number} item - Item internal ID
   * @param {string} lotText - Lot (inventory number) text
   * @returns {string} Inventory number internal ID
   */
  const resolveLot = (item, lotText) => {
    const key = `${item}|${lotText}`;
    if (lotCache[key] !== undefined) return lotCache[key];
    let id = '';
    search.create({
      type: 'inventorynumber',
      filters: [['item', 'anyof', item], 'AND', ['inventorynumber', 'is', lotText]],
      columns: ['internalid']
    }).run().each((r) => { id = r.id; return false; });
    if (!id) throw new JJError('JJ_LOT_NOT_FOUND', `Lot ${lotText} not found for item ${item}.`);
    lotCache[key] = id;
    return id;
  };
 
  // Loads the Created From record only when it is a Purchase Order; otherwise returns null.
  /**
   * @param {string|number} createdFrom - Created From transaction internal ID
   * @returns {Record|null} The Purchase Order record, or null when Created From is not a Purchase Order
   */
  const loadCreatedFromPo = (createdFrom) => {
    if (!createdFrom) return null;
    const t = search.lookupFields({ type: search.Type.TRANSACTION, id: createdFrom, columns: ['type'] }).type;
    if (!t || !t.length || t[0].value !== 'PurchOrd') return null;
    return record.load({ type: record.Type.PURCHASE_ORDER, id: createdFrom });
  };
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {Object<string, string>} Line unique keys keyed by line number
   */
  const getIrLineKeys = (irId) => {
    const map = {};
    search.create({
      type: search.Type.ITEM_RECEIPT,
      filters: [['internalid', 'anyof', irId], 'AND', ['mainline', 'is', 'F']],
      columns: ['line', 'lineuniquekey']
    }).run().each((r) => {
      const ln = String(r.getValue('line') || '');
      const ukey = String(r.getValue('lineuniquekey') || '');
      if (ln) map[ln] = ukey;
      return true;
    });
    return map;
  };
    /**
     * @param {string|number} irId - Item Receipt internal ID
     * @returns {Object} Receipt context: header values, item class and received lines with inventory details
     */
    const loadReceipt = (irId) => {
    const ir = record.load({ type: record.Type.ITEM_RECEIPT, id: irId });
    const irLineKeys = getIrLineKeys(irId);
    const poRec = loadCreatedFromPo(ir.getValue({ fieldId: 'createdfrom' }));
    const lines = [];
    const n = ir.getLineCount({ sublistId: 'item' });
    for (let i = 0; i < n; i++) {
      if (!isTrue(ir.getSublistValue({ sublistId: 'item', fieldId: 'itemreceive', line: i }))) continue;
      const qty = round(ir.getSublistValue({ sublistId: 'item', fieldId: 'quantity', line: i }));
      if (qty <= 0) continue;
      const line = {
        item: String(ir.getSublistValue({ sublistId: 'item', fieldId: 'item', line: i })),
        itemText: ir.getSublistText({ sublistId: 'item', fieldId: 'item', line: i }),
        srcLoc: String(ir.getSublistValue({ sublistId: 'item', fieldId: 'location', line: i }) ||
          ir.getValue({ fieldId: 'location' }) || ''),
        srcLocText: ir.getSublistText({ sublistId: 'item', fieldId: 'location', line: i }),
        qty, details: []
      };

      // IR values: fetch line from sublist, and lineuniquekey from sublist or transaction search
      line.irLine = String(ir.getSublistValue({ sublistId: 'item', fieldId: 'line', line: i }) || '');
      line.irLineUniqueKey = String(
        ir.getSublistValue({ sublistId: 'item', fieldId: 'lineuniquekey', line: i }) ||
        irLineKeys[line.irLine] || ''
      );


      // PO values: the IR line's orderline is the PO line number
      line.poLine = '';
      line.poLineUniqueKey = '';
      if (poRec) {
        const orderLine = ir.getSublistValue({ sublistId: 'item', fieldId: 'orderline', line: i });
        const poLineIndex = orderLine ? poRec.findSublistLineWithValue({ sublistId: 'item', fieldId: 'line', value: orderLine }) : -1;
        if (poLineIndex >= 0) {
          line.poLine = String(poRec.getSublistValue({ sublistId: 'item', fieldId: 'line', line: poLineIndex }) || '');
          line.poLineUniqueKey = String(poRec.getSublistValue({ sublistId: 'item', fieldId: 'lineuniquekey', line: poLineIndex }) || '');
        } else {
          log.error('PO line not found', `IR ${irId} line ${line.irLine}: no PO line matches orderline "${orderLine}".`);
        }
      }

      let sub = null;
      try { sub = ir.getSublistSubrecord({ sublistId: 'item', fieldId: 'inventorydetail', line: i }); } catch (e) { sub = null; }
      if (sub) {
        const m = sub.getLineCount({ sublistId: 'inventoryassignment' });
        for (let j = 0; j < m; j++) {
          const lotText = sub.getSublistValue({ sublistId: 'inventoryassignment', fieldId: 'receiptinventorynumber', line: j });
          line.details.push({
            lotText: lotText || '',
            lotId: lotText ? resolveLot(line.item, lotText) : '',
            bin: sub.getSublistValue({ sublistId: 'inventoryassignment', fieldId: 'binnumber', line: j }) || '',
            binText: sub.getSublistText({ sublistId: 'inventoryassignment', fieldId: 'binnumber', line: j }) || '',
            status: sub.getSublistValue({ sublistId: 'inventoryassignment', fieldId: 'inventorystatus', line: j }) || '',
            qty: round(sub.getSublistValue({ sublistId: 'inventoryassignment', fieldId: 'quantity', line: j }))
          });
        }
        const detTotal = round(line.details.reduce((a, d) => a + d.qty, 0));
        if (line.details.length && Math.abs(detTotal - qty) > QTY_TOL) {
          throw new JJError('JJ_DETAIL_MISMATCH', `Inventory detail (${detTotal}) does not match line quantity (${qty}) for ${line.itemText}.`);
        }
      }
      lines.push(line);
    }
    return {
      irId, tranId: ir.getValue({ fieldId: 'tranid' }),
      irNumber: ir.getValue({ fieldId: 'transactionnumber' }) || ir.getValue({ fieldId: 'tranid' }) || '',
      po: ir.getValue({ fieldId: 'createdfrom' }),
      vendor: ir.getValue({ fieldId: 'entity' }), subsidiary: ir.getValue({ fieldId: 'subsidiary' }),
      itemClass: getReceiptClass(ir), lines
    };
  };
 
  // ---------- Group by destination (validates routing) ----------
  /**
   * @param {Object} ctx - Receipt context from loadReceipt
   * @param {Object<string, Object>} routes - Class Routing rows from getRoutes
   * @returns {Array<Object>} Lines grouped by destination location
   */
  const buildGroups = (ctx, routes) => {
    const cls = ctx.itemClass;
    if (!cls || !cls.id) {
      throw new JJError('JJ_NO_CLASS', `Item Class (${F.IR_CLASS}) is empty on the Item Receipt and its Purchase Order.`);
    }
    const route = routes[cls.id];
    if (!route) throw new JJError('JJ_ROUTE_MISSING', `No active Class Routing record for class "${cls.text}".`);
    if (!route.transfer) return []; // class does not need a transfer (e.g. consumables)
    const groups = {};
    ctx.lines.forEach((l) => {
      if (!route.destLoc) throw new JJError('JJ_ROUTE_INVALID', `Class Routing for "${cls.text}" has no destination location.`);
      if (!route.destBin) throw new JJError('JJ_ROUTE_INVALID', `Class Routing for "${cls.text}" has no destination bin.`);
      if (!route.invStatus) throw new JJError('JJ_ROUTE_INVALID', `Class Routing for "${cls.text}" has no Inventory Status.`);
      const binLoc = getBinLocation(route.destBin);
      if (binLoc && binLoc !== route.destLoc) {
        throw new JJError('JJ_ROUTE_INVALID', `Class Routing for "${cls.text}": bin ${route.destBinText} does not belong to ${route.destLocText}.`);
      }
      if (!l.srcLoc) throw new JJError('JJ_NO_SOURCE_LOC', `Line for ${l.itemText} has no location.`);
      if (l.srcLoc === route.destLoc) throw new JJError('JJ_ROUTE_INVALID', `Source and destination location are the same for ${l.itemText}.`);
 
      let g = groups[route.destLoc];
      if (!g) {
        g = groups[route.destLoc] = {
          destLoc: route.destLoc, destLocText: route.destLocText, destBin: route.destBin, destBinText: route.destBinText,
          invStatus: route.invStatus, invStatusText: route.invStatusText,
          qcRequired: route.qcRequired, srcLoc: l.srcLoc, srcLocText: l.srcLocText, lines: [], total: 0
        };
      }
      if (g.srcLoc !== l.srcLoc) throw new JJError('JJ_MULTI_SOURCE', `Lines going to ${g.destLocText} come from more than one source location.`);
      if (g.destBin !== route.destBin || g.invStatus !== route.invStatus || g.qcRequired !== route.qcRequired) {
        throw new JJError('JJ_ROUTE_CONFLICT', `Classes routed to ${g.destLocText} have different bin / inventory status / QC settings.`);
      }
      g.lines.push(l);
      g.total = round(g.total + l.qty);
    });
    return Object.keys(groups).map((k) => groups[k]);
  };
 
  // ---------- Existence checks (duplicate prevention) ----------
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @param {string} destLoc - Destination location internal ID
   * @returns {string} Inventory Transfer internal ID, or empty when none exists
   */
  const findTransfer = (irId, destLoc) => {
    let id = '';
    search.create({
      type: search.Type.INVENTORY_TRANSFER,
      filters: [[F.TX_SRC_IR, 'anyof', irId], 'AND', ['mainline', 'is', 'T'], 'AND', ['transferlocation', 'anyof', destLoc]],
      columns: ['internalid']
    }).run().each((r) => { id = r.id; return false; });
    return id;
  };
 
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @param {string} destLoc - Destination location internal ID
   * @returns {string} IR-QA internal ID, or empty when none exists
   */
  const findIrqa = (irId, destLoc) => {
    let id = '';
    search.create({
      type: REC.IRQA,
      filters: [['isinactive', 'is', 'F'], 'AND', ['custrecord_jj_irqa_ir', 'anyof', irId], 'AND', ['custrecord_jj_irqa_loc', 'anyof', destLoc]],
      columns: ['internalid']
    }).run().each((r) => { id = r.id; return false; });
    return id;
  };
 
    /**
     * @param {string|number} irqaId - IR-QA internal ID
     * @returns {Object<string, {id: string, qty: number}>} Existing QC records keyed by item, lot and IR line key
     */
    const getQcMap = (irqaId) => {
    const map = {};
    search.create({
      type: REC.QC,
      filters: [['isinactive', 'is', 'F'], 'AND', ['custrecord_jj_qc_parent', 'anyof', irqaId]],
      columns: ['custrecord_jj_qc_item', 'custrecord_jj_qc_lot', QC_SRC.IR_LINE_KEY, 'custrecord_jj_qc_qty']
    }).run().each((r) => {
      const key = `${r.getValue('custrecord_jj_qc_item')}|${r.getValue('custrecord_jj_qc_lot') || ''}|${r.getValue(QC_SRC.IR_LINE_KEY) || ''}`;
      map[key] = { id: r.id, qty: round(r.getValue('custrecord_jj_qc_qty')) };
      return true;
    });
    return map;
  };

 
  // ---------- Stock ----------
  /**
   * @param {string} loc - Location internal ID
   * @param {string} item - Item internal ID
   * @param {string} lotId - Inventory number internal ID
   * @param {string} bin - Bin internal ID
   * @param {string} status - Inventory status internal ID
   * @returns {number|null} On-hand quantity, or null when the line is not lot / bin tracked
   */
  const getOnHand = (loc, item, lotId, bin, status) => {
    if (!lotId && !bin) return null; // not bin / lot tracked: NetSuite validates on save
    const filters = [['item', 'anyof', item], 'AND', ['location', 'anyof', loc]];
    if (lotId) filters.push('AND', ['inventorynumber', 'anyof', lotId]);
    if (bin) filters.push('AND', ['binnumber', 'anyof', bin]);
    if (status) filters.push('AND', ['status', 'anyof', status]);
    let total = 0;
    search.create({ type: 'inventorybalance', filters, columns: [search.createColumn({ name: 'onhand' })] })
      .run().each((r) => { total += Number(r.getValue('onhand')) || 0; return true; });
    return round(total);
  };
 
  /**
   * @param {Object} group - Destination group from buildGroups
   * @returns {void}
   */
  const assertOnHand = (group) => {
    const need = {};
    group.lines.forEach((l) => l.details.forEach((d) => {
      if (!d.lotId && !d.bin) return;
      const key = [l.item, d.lotId, d.bin, d.status].join('|');
      need[key] = need[key] || { item: l.item, itemText: l.itemText, lot: d.lotId, lotText: d.lotText, bin: d.bin, binText: d.binText, status: d.status, qty: 0 };
      need[key].qty = round(need[key].qty + d.qty);
    }));
    Object.keys(need).forEach((k) => {
      const n = need[k];
      const have = getOnHand(group.srcLoc, n.item, n.lot, n.bin, n.status);
      if (have !== null && have + QTY_TOL < n.qty) {
        throw new JJError('JJ_XFER_NO_STOCK',
          `Not enough stock in ${group.srcLocText} / ${n.binText || 'no bin'} for ${n.itemText}${n.lotText ? ' lot ' + n.lotText : ''}: need ${n.qty}, on hand ${have}.`);
      }
    });
  };
 
  // IR line has no inventory detail: find the source bin(s) that actually hold the stock
  /**
   * @param {string} item - Item internal ID
   * @param {string} itemText - Item name
   * @param {string} loc - Source location internal ID
   * @param {string} locText - Source location name
   * @param {number} qty - Quantity to allocate
   * @returns {Array<Object>|null} Source bin allocations, or null when the location does not use bins for the item
   */
  const allocateSourceBins = (item, itemText, loc, locText, qty) => {
    const bins = [];
    search.create({
      type: 'inventorybalance',
      filters: [['item', 'anyof', item], 'AND', ['location', 'anyof', loc], 'AND', ['onhand', 'greaterthan', 0], 'AND', ['binnumber', 'noneof', '@NONE@']],
      columns: [search.createColumn({ name: 'binnumber' }), search.createColumn({ name: 'status' }), search.createColumn({ name: 'onhand' })]
    }).run().each((r) => { bins.push({ bin: r.getValue('binnumber'), status: r.getValue('status') || '', qty: Number(r.getValue('onhand')) || 0 }); return true; });
    if (!bins.length) return null; // source location does not use bins for this item
    const out = [];
    let left = qty;
    bins.forEach((b) => {
      if (left <= QTY_TOL) return;
      const take = round(Math.min(b.qty, left));
      out.push({ lotId: '', bin: b.bin, status: b.status, qty: take });
      left = round(left - take);
    });
    if (left > QTY_TOL) {
      throw new JJError('JJ_XFER_NO_STOCK', `Not enough binned stock in ${locText} for ${itemText}: need ${qty}, short by ${left}.`);
    }
    return out;
  };
 
  // ---------- Create standard Inventory Transfer ----------
  /**
   * @param {Object} ctx - Receipt context from loadReceipt
   * @param {Object} group - Destination group from buildGroups
   * @returns {string} Inventory Transfer internal ID
   */
  const createTransfer = (ctx, group) => {
    const tx = record.create({ type: record.Type.INVENTORY_TRANSFER, isDynamic: true });
    if (runtime.isFeatureInEffect({ feature: 'SUBSIDIARIES' }) && ctx.subsidiary) {
      tx.setValue({ fieldId: 'subsidiary', value: ctx.subsidiary });
    }
    tx.setValue({ fieldId: 'location', value: group.srcLoc });
    tx.setValue({ fieldId: 'transferlocation', value: group.destLoc });
    tx.setValue({ fieldId: 'memo', value: `Transfer to inspection - Item Receipt ${ctx.tranId}` });
    tx.setValue({ fieldId: F.TX_SRC_IR, value: ctx.irId });
    tx.setValue({ fieldId: F.TX_STEP, value: QA_STEP.LOCATION_TRANSFER });
    tx.setValue({ fieldId: F.TX_SYS, value: true });
 
    group.lines.forEach((l) => {
      tx.selectNewLine({ sublistId: 'inventory' });
      tx.setCurrentSublistValue({ sublistId: 'inventory', fieldId: 'item', value: l.item });
      tx.setCurrentSublistValue({ sublistId: 'inventory', fieldId: 'adjustqtyby', value: l.qty });
      if (l.details.some((d) => d.lotId || d.bin) || group.destBin || group.invStatus) {
        const sub = tx.getCurrentSublistSubrecord({ sublistId: 'inventory', fieldId: 'inventorydetail' });
        const dets = l.details.length ? l.details :
          (allocateSourceBins(l.item, l.itemText, group.srcLoc, group.srcLocText, l.qty) || [{ lotId: '', bin: '', status: '', qty: l.qty }]);
        dets.forEach((d) => {
    sub.selectNewLine({ sublistId: 'inventoryassignment' });

    if (d.lotId) {
        sub.setCurrentSublistValue({
            sublistId: 'inventoryassignment',
            fieldId: 'issueinventorynumber',
            value: d.lotId
        });
    }

    if (d.bin) {
        sub.setCurrentSublistValue({
            sublistId: 'inventoryassignment',
            fieldId: 'binnumber',
            value: d.bin
        });
    }

    // Set source status only when available
    if (
        d.bin &&
        d.status &&
        !sub.getCurrentSublistValue({
            sublistId: 'inventoryassignment',
            fieldId: 'inventorystatus'
        })
    ) {
        sub.setCurrentSublistValue({
            sublistId: 'inventoryassignment',
            fieldId: 'inventorystatus',
            value: d.status
        });
    }

    // 1. Set Quantity FIRST so NetSuite does not overwrite destination fields
    sub.setCurrentSublistValue({
        sublistId: 'inventoryassignment',
        fieldId: 'quantity',
        value: d.qty
    });

    // 2. Destination Bin from Class Route (custrecord_jj_rt_dest_bin)
    sub.setCurrentSublistValue({
        sublistId: 'inventoryassignment',
        fieldId: 'tobinnumber',
        value: group.destBin
    });

    // 3. Destination Inventory Status (Pre QC) from Class Route (custrecord_jj_loc_inv_status), set LAST
    sub.setCurrentSublistValue({
        sublistId: 'inventoryassignment',
        fieldId: 'toinventorystatus',
        value: group.invStatus
    });

    sub.commitLine({
        sublistId: 'inventoryassignment'
    });
});

      }
      tx.commitLine({ sublistId: 'inventory' });
    });
    return String(tx.save());
  };
 
  /**
   * @param {string} xferId - Inventory Transfer internal ID
   * @param {string} irqaId - IR-QA internal ID
   * @returns {void}
   */
  const linkTransfer = (xferId, irqaId) => {
    const cur = search.lookupFields({ type: search.Type.INVENTORY_TRANSFER, id: xferId, columns: [F.TX_IRQA] });
    if (cur[F.TX_IRQA] && cur[F.TX_IRQA].length) return;
    record.submitFields({
      type: record.Type.INVENTORY_TRANSFER, id: xferId,
      values: { [F.TX_IRQA]: irqaId }, options: { enableSourcing: false, ignoreMandatoryFields: true }
    });
  };
 
  // ---------- IR-QA and QC ----------
  // Name is mandatory on a custom record when "Include Name Field" is checked (max 83 chars).
  // Only set it when the field exists, so this works whether the box is checked or not.
  /**
   * @param {Record} rec - Record to update
   * @param {string} value - Name to set (cut to 83 characters)
   * @returns {void}
   */
  const setNameIfPresent = (rec, value) => {
    try {
      rec.setValue({ fieldId: 'name', value: String(value).substring(0, 83) });
    } catch (e) {
      log.error('setNameIfPresent failed', e.message || e);
    }
  };
 
  /**
   * @param {Record} rec - Record to update
   * @param {string} fieldId - Field internal ID
   * @param {*} value - Value to set
   * @returns {void}
   */
  const setIfPresent = (rec, fieldId, value) => {
    try {
      rec.setValue({ fieldId, value });
    } catch (e) {
      log.error(`setIfPresent failed (${fieldId})`, e.message || e);
    }
  };
 
 
  // Sets a list field from distinct values. Multi-select gets all values; a single-select gets the value only when
  // there is exactly one (a single-select cannot hold several items / lots, so it is left empty and logged).
  /**
   * @param {Record} rec - Record to update
   * @param {string} fieldId - Field internal ID
   * @param {string[]} values - Distinct internal IDs to set
   * @returns {void}
   */
  const setListField = (rec, fieldId, values) => {
    if (!values.length) return;
    try {
      const f = rec.getField({ fieldId });
      if (f && f.type === 'multiselect') {
        rec.setValue({ fieldId, value: values });
      } else if (values.length === 1) {
        rec.setValue({ fieldId, value: values[0] });
      } else {
        log.audit('IR-QA field left empty', `${fieldId} is single-select but ${values.length} values apply (${values.join(', ')}).`);
      }
    } catch (e) {
      log.error(`setListField failed (${fieldId})`, e.message || e);
    }
  };

  /**
   * @param {Object} ctx - Receipt context from loadReceipt
   * @param {Object} group - Destination group from buildGroups
   * @param {string} xferId - Inventory Transfer internal ID
   * @returns {string} IR-QA internal ID
   */
  const createIrqa = (ctx, group, xferId) => {
    const r = record.create({ type: REC.IRQA , isDynamic: true});
    const rawDoc = String(ctx.tranId || ctx.irNumber || ctx.irId).replace(/^ITEMRCPT/i, 'IR');     
    const docNum = rawDoc.startsWith('#') ? rawDoc : `#${rawDoc}`;     
    const qaName = `QA-${docNum}`.substring(0, 83);
    setIfPresent(r, 'name', qaName); // standard Name field, if "Include Name Field" is checked
    setIfPresent(r, 'custrecord_jj_name', qaName); // custom name field
    r.setValue({ fieldId: 'custrecord_jj_irqa_ir', value: ctx.irId });
    if (ctx.po) r.setValue({ fieldId: 'custrecord_jj_irqa_po', value: ctx.po });
    if (ctx.vendor) r.setValue({ fieldId: 'custrecord_jj_irqa_vendor', value: ctx.vendor });
    if (ctx.subsidiary) r.setValue({ fieldId: 'custrecord_jj_irqa_sub', value: ctx.subsidiary });
    r.setValue({ fieldId: 'custrecord_jj_irqa_loc', value: group.destLoc });
    r.setValue({ fieldId: 'custrecord_jj_irqa_xfer', value: xferId });
    r.setValue({ fieldId: 'custrecord_jj_irqa_status', value: IRQA_STATUS.PENDING });

    // Item, lot and date/time of transfer
    const irqaItems = [...new Set(group.lines.map((l) => l.item).filter(Boolean))];
    const irqaLots = [...new Set(group.lines.reduce((a, l) => a.concat(l.details.map((d) => d.lotId)), []).filter(Boolean))];
    setListField(r, 'custrecord_jj_irqa_item', irqaItems);
    setListField(r, 'custrecord_jj_irqa_lot', irqaLots);
    setIfPresent(r, 'custrecord_jj_irqa_date', new Date());

    try {
      return String(r.save());
    } catch (e) {
      throw new JJError('JJ_IRQA_CREATE', `IR-QA could not be saved (name sent: "${qaName}"): ${e.message || e}`);
    }
  };
 
    /**
     * @param {Object} group - Destination group from buildGroups
     * @returns {Array<Object>} One QC demand per item, lot and IR line
     */
    const buildQcDemands = (group) => {
    const map = {};
    group.lines.forEach((l) => {
      const dets = l.details.length ? l.details : [{ lotId: '', qty: l.qty }];
      dets.forEach((d) => {
        const key = `${l.item}|${d.lotId || ''}|${l.irLineUniqueKey}`;
        map[key] = map[key] || {
          key, item: l.item, lot: d.lotId || '', lotText: d.lotText || '', qty: 0,
          irLine: l.irLine, irLineUniqueKey: l.irLineUniqueKey, poLine: l.poLine, poLineUniqueKey: l.poLineUniqueKey
        };
        map[key].qty = round(map[key].qty + d.qty);
      });
    });
    return Object.keys(map).map((k) => map[k]);
  };

 
  // Sets a reference field with the internal ID when it is a list/record field, or with the text when it is a text field.
  /**
   * @param {Record} rec - Record to update
   * @param {string} fieldId - Field internal ID
   * @param {string} id - Internal ID, used when the field is a list / record field
   * @param {string} text - Text, used when the field is a text field
   * @returns {void}
   */
  const setRefField = (rec, fieldId, id, text) => {
    if (!id) return;
    try {
      const f = rec.getField({ fieldId });
      const isList = f && (f.type === 'select' || f.type === 'multiselect');
      rec.setValue({ fieldId, value: isList ? id : (text || id) });
    } catch (e) {
      log.error(`setRefField failed (${fieldId})`, e.message || e);
    }
  };

  /**
   * @param {Object} ctx - Receipt context from loadReceipt
   * @param {string} irqaId - IR-QA internal ID
   * @param {Object} group - Destination group from buildGroups
   * @returns {number} Number of QC records created
   */
  const ensureQcs = (ctx, irqaId, group) => {
    const demands = buildQcDemands(group);
    const existing = getQcMap(irqaId);
    let created = 0;
    demands.forEach((d) => {
      if (existing[d.key]) return;
      checkGovernance();
      const r = record.create({ type: REC.QC });
      setNameIfPresent(r, `QC ${irqaId} - ${d.item}${d.lot ? ' - ' + d.lot : ''} - L${d.irLine}`);
      r.setValue({ fieldId: 'custrecord_jj_qc_parent', value: irqaId });
      r.setValue({ fieldId: QC_HDR.IR, value: ctx.irId });
      if (ctx.po) r.setValue({ fieldId: QC_HDR.PO, value: ctx.po });
      if (ctx.vendor) r.setValue({ fieldId: QC_HDR.VENDOR, value: ctx.vendor });
      r.setValue({ fieldId: 'custrecord_jj_qc_item', value: d.item });
      if (d.lot) r.setValue({ fieldId: 'custrecord_jj_qc_lot', value: d.lot });
      if (d.lot) setRefField(r, 'custrecord_jj_qcd_lot_no', d.lot, d.lotText);
      setRefField(r, 'custrecord_jj_qcd_bin', group.destBin, group.destBinText);
      r.setValue({ fieldId: 'custrecord_jj_qc_ir_line', value: d.irLine });
      r.setValue({ fieldId: QC_SRC.PO_LINE, value: d.poLine });
      r.setValue({ fieldId: QC_SRC.PO_LINE_KEY, value: d.poLineUniqueKey });
      r.setValue({ fieldId: QC_SRC.IR_LINE, value: d.irLine });
      r.setValue({ fieldId: QC_SRC.IR_LINE_KEY, value: d.irLineUniqueKey });
      r.setValue({ fieldId: 'custrecord_jj_qc_qty', value: d.qty });
      r.setValue({ fieldId: 'custrecord_jj_qc_verified', value: 0 });
      r.setValue({ fieldId: 'custrecord_jj_qc_tobe_verified', value: d.qty });
      r.setValue({ fieldId: 'custrecord_jj_qc_status', value: QC_STATUS.PENDING });
      let qcId;
      try { qcId = String(r.save()); } catch (e) {
        throw new JJError('JJ_QC_CREATE', `QC record could not be saved for item ${d.item}: ${e.message || e}`);
      }
      existing[d.key] = { id: qcId, qty: d.qty };
      created++;
    });
    const have = round(Object.keys(existing).reduce((a, k) => a + existing[k].qty, 0));
    const want = round(demands.reduce((a, d) => a + d.qty, 0));
    if (Math.abs(have - want) > QTY_TOL) {
      throw new JJError('JJ_QC_QTY_MISMATCH', `QC quantity (${have}) does not match the transferred quantity (${want}).`);
    }
    return created;
  };
 
  // ---------- One destination: each step creates only what is missing ----------
  /**
   * @param {Object} ctx - Receipt context from loadReceipt
   * @param {Object} group - Destination group from buildGroups
   * @returns {Object} What was created or already existed for the destination
   */
  const processGroup = (ctx, group) => {
    checkGovernance();
    const out = { dest: group.destLocText, transferId: '', transferCreated: false, irqaId: '', irqaCreated: false, qcCreated: 0 };
 
    out.transferId = findTransfer(ctx.irId, group.destLoc);
    if (!out.transferId) {
      assertOnHand(group); // only when the transfer is still to be made
      out.transferId = createTransfer(ctx, group);
      out.transferCreated = true;
      log.audit('Inventory Transfer created', `IR ${ctx.irId} -> ${group.destLocText}: ${out.transferId}`);
    }
 
    if (group.qcRequired) {
      out.irqaId = findIrqa(ctx.irId, group.destLoc);
      if (!out.irqaId) {
        out.irqaId = createIrqa(ctx, group, out.transferId);
        out.irqaCreated = true;
      }
      linkTransfer(out.transferId, out.irqaId);
      out.qcCreated = ensureQcs(ctx, out.irqaId, group);
    }
    return out;
  };
 
  // ---------- Main entry ----------
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {{success: boolean, errors: string[], results: Object[]}} Result of the transfer run
   */
  const processReceipt = (irId) => {
    log.audit('Transfer to Inspection module', 'version v9-body-class-route running for IR ' + irId);
    acquireLock(irId); // throws before touching the status if busy / not eligible
    const results = [];
    const errors = [];
    let groupsFound = 0;
    try {
      const ctx = loadReceipt(irId);
      const groups = buildGroups(ctx, getRoutes());
      groupsFound = groups.length;
      groups.forEach((g) => {
        try {
          results.push(processGroup(ctx, g));
        } catch (e) {
          log.error(`Group failed: IR ${irId} -> ${g.destLocText}`, e.message || e);
          errors.push(`${g.destLocText}: ${e.message || e}`);
        }
      });
    } catch (e) {
      log.error(`Validation failed: IR ${irId}`, e.message || e);
      errors.push(e.message || String(e));
    }
 
    if (errors.length) {
      setStatus(irId, XFER.FAILED, errors.join('\n'));
      return { success: false, errors, results };
    }
    const irqaId = (results.find((r) => r.irqaId) || {}).irqaId || '';
    setStatus(irId, groupsFound ? XFER.TRANSFERRED : XFER.NOT_REQUIRED, '', irqaId);
    return { success: true, errors: [], results };
  };
 
  // ---------- Preview for the Suitelet GET ----------
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {Object} Status, last error, transaction number, preview rows and any error
   */
  const getPreview = (irId) => {
    const s = getStatus(irId);
    const out = { status: s.status, lastError: s.error, tranId: '', rows: [], error: '' };
    try {
      const ctx = loadReceipt(irId);
      out.tranId = ctx.tranId;
      buildGroups(ctx, getRoutes()).forEach((g) => {
        const done = !!findTransfer(irId, g.destLoc);
        g.lines.forEach((l) => {
          const dets = l.details.length ? l.details : [{ lotText: '', binText: '', bin: '', lotId: '', status: '', qty: l.qty }];
          dets.forEach((d) => {
            const have = done ? null : getOnHand(g.srcLoc, l.item, d.lotId, d.bin, d.status);
            out.rows.push({
              dest: g.destLocText, item: l.itemText, lot: d.lotText, qty: d.qty,
              fromBin: d.binText, toBin: g.destBinText, toStatus: g.invStatusText, onHand: have === null ? '' : have,
              state: done ? 'Already transferred' : (have !== null && have + QTY_TOL < d.qty ? 'Insufficient stock' : 'Ready')
            });
          });
        });
      });
    } catch (e) {
      out.error = e.message || String(e);
    }
    return out;
  };
 
  return {
    F, XFER, JJError, esc, isAuthorized, isAdmin, getStatus, receiptNeedsTransfer, diagnoseReceipt,
    processReceipt, getPreview, resetStuck
  };
});