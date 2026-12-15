/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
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
 * Description : Suitelet that runs the Transfer to Inspection process for an Item Receipt.
 *               It works only for Item Receipts that use form 355 or 357; any other form is refused.
 *               GET shows a preview of the inventory to be transferred (destination, item, lot, quantity, from bin, to bin, to status,
 *               source on-hand, state) together with any error, Processing or Already Transferred message.
 *               POST (after confirmation) creates the Inventory Transfer, IR-QA and QC records per destination and shows
 *               the result, including what was created or already existed. If a step fails, the completed work is listed
 *               and is not repeated when the transfer is run again.
 * REVISION HISTORY :
 *
 * @version 1.0 RAFMO-125 : 2-December-2026 : Created the initial build by JJ0494
 * *********************************************************************************************************************************
 */

define(['N/ui/serverWidget', 'N/url', 'N/log', 'N/search', './jj_cm_ir_transfer_inspection'],
  (serverWidget, url, log, search, cm) => {

    // Transfer to Inspection is only available on these Item Receipt forms
    const ALLOWED_FORMS = ['355', '357'];

    /**
     * @param {string|number} irId - Item Receipt internal ID
     * @returns {string} Custom form internal ID of the receipt
     */
    const getFormId = (irId) => {
      const r = search.lookupFields({
        type: search.Type.ITEM_RECEIPT,
        id: irId,
        columns: ['customform']
      });
      return r.customform && r.customform.length ? String(r.customform[0].value) : '';
    };

    /**
     * @param {string} type - Banner type: ok, err or info
     * @param {string} title - Banner title
     * @param {string} body - Banner text (line breaks are kept)
     * @returns {string} Banner HTML
     */
    const banner = (type, title, body) => {
      const colors = { ok: '#2e7d32', err: '#c62828', info: '#1565c0' };
      return `<div style="border-left:4px solid ${colors[type]};padding:8px 12px;margin:6px 0;background:#f7f7f7">
        <b>${cm.esc(title)}</b><br>${cm.esc(body).replace(/\n/g, '<br>')}</div>`;
    };

    /**
     * @param {Form} form - Suitelet form
     * @param {string} id - Field ID
     * @param {string} value - Default value
     * @returns {Field} The hidden field
     */
    const addHidden = (form, id, value) => {
      const f = form.addField({ id, type: serverWidget.FieldType.TEXT, label: id });
      f.updateDisplayType({ displayType: serverWidget.FieldDisplayType.HIDDEN });
      f.defaultValue = value;
      return f;
    };

    /**
     * @param {string} title - Form title
     * @param {string|number} irId - Item Receipt internal ID
     * @returns {Form} Form with the client script and the hidden Item Receipt field
     */
    const baseForm = (title, irId) => {
      const form = serverWidget.createForm({ title });
      form.clientScriptModulePath = './jj_cs_ir_transfer_inspection.js';
      addHidden(form, 'custpage_jj_irid', irId || '');
      return form;
    };

    /**
     * @param {string|number} irId - Item Receipt internal ID
     * @returns {Form} Preview form
     */
    const buildPreview = (irId) => {
      const p = cm.getPreview(irId);
      const form = baseForm(`Transfer to Inspection${p.tranId ? ' - ' + p.tranId : ''}`, irId);
      const action = addHidden(form, 'custpage_action', 'transfer');
      const msg = form.addField({ id: 'custpage_msg', type: serverWidget.FieldType.INLINEHTML, label: ' ' });

      let html = '';
      if (p.error) html += banner('err', 'Cannot transfer', p.error);
      if (p.status === cm.XFER.FAILED && p.lastError) html += banner('err', 'Last attempt failed. Fix the cause and run again.', p.lastError);
      if (p.status === cm.XFER.PROCESSING) html += banner('info', 'Processing', 'This receipt is being processed. If it is stuck, an administrator can reset it.');
      if (p.status === cm.XFER.TRANSFERRED) html += banner('ok', 'Already transferred', 'Nothing more to do for this receipt.');
      msg.defaultValue = html;

      const sl = form.addSublist({ id: 'custpage_lines', type: serverWidget.SublistType.LIST, label: 'Inventory to transfer' });
      const cols = [['dest', 'Destination'], ['item', 'Item'], ['lot', 'Lot'], ['qty', 'Quantity'],
        ['from', 'From bin'], ['to', 'To bin'], ['tostatus', 'To status'], ['onhand', 'On hand (source)'], ['state', 'State']];
      cols.forEach((c) => sl.addField({ id: `custpage_${c[0]}`, type: serverWidget.FieldType.TEXT, label: c[1] }));
      const val = (v) => (v === '' || v == null ? ' ' : String(v));
      p.rows.forEach((r, i) => {
        const vals = { dest: r.dest, item: r.item, lot: r.lot, qty: r.qty, from: r.fromBin, to: r.toBin, tostatus: r.toStatus, onhand: r.onHand, state: r.state };
        Object.keys(vals).forEach((k) => sl.setSublistValue({ id: `custpage_${k}`, line: i, value: val(vals[k]) }));
      });

      const eligible = p.status === cm.XFER.PENDING || p.status === cm.XFER.FAILED;
      if (eligible && !p.error && p.rows.length) {
        form.addSubmitButton({ label: 'Transfer to Inspection' });
      } else if (p.status === cm.XFER.PROCESSING && cm.isAdmin()) {
        action.defaultValue = 'reset';
        form.addSubmitButton({ label: 'Reset stuck status' });
      }
      form.addButton({ id: 'custpage_back', label: 'Back to Item Receipt', functionName: 'goBack' });
      return form;
    };

    /**
     * @param {string|number} irId - Item Receipt internal ID
     * @param {Object} result - Result from processReceipt
     * @returns {Form} Result form
     */
    const buildResult = (irId, result) => {
      const form = baseForm('Transfer to Inspection - Result', irId);
      const msg = form.addField({ id: 'custpage_msg', type: serverWidget.FieldType.INLINEHTML, label: ' ' });
      let html = '';
      if (result.success) {
        const lines = result.results.map((r) =>
          `${r.dest}: transfer ${r.transferId}${r.transferCreated ? ' (created)' : ' (existing)'}` +
          (r.irqaId ? `, IR-QA ${r.irqaId}${r.irqaCreated ? ' (created)' : ' (existing)'}, ${r.qcCreated} QC record(s) created` : ', no QC required'));
        html = banner('ok', 'Transfer completed', lines.length ? lines.join('\n') : 'No lines needed a transfer.');
      } else {
        html = banner('err', 'Transfer failed. Nothing already completed will be repeated when you run it again.', result.errors.join('\n'));
        if (result.results.length) {
          html += banner('info', 'Completed before the failure',
            result.results.map((r) => `${r.dest}: transfer ${r.transferId}${r.irqaId ? ', IR-QA ' + r.irqaId : ''}`).join('\n'));
        }
      }
      msg.defaultValue = html;
      form.addButton({ id: 'custpage_back', label: 'Back to Item Receipt', functionName: 'goBack' });
      return form;
    };

    /**
     * @param {string|number} irId - Item Receipt internal ID
     * @param {Error} e - Error that refused the request
     * @returns {Form} Error form
     */
    const buildError = (irId, e) => {
      const form = baseForm('Transfer to Inspection', irId);
      const msg = form.addField({ id: 'custpage_msg', type: serverWidget.FieldType.INLINEHTML, label: ' ' });
      msg.defaultValue = banner('err', 'Request refused', e.message || String(e));
      form.addButton({ id: 'custpage_back', label: 'Back to Item Receipt', functionName: 'goBack' });
      return form;
    };

    /**
     * @param {Object} context - Suitelet context
     * @param {ServerRequest} context.request - Request
     * @param {ServerResponse} context.response - Response
     * @returns {void}
     */
    const onRequest = (context) => {
      const { request, response } = context;
      const irId = request.parameters.irId || request.parameters.custpage_jj_irid;
      try {
        if (!irId) throw new cm.JJError('JJ_NO_IR', 'No Item Receipt was supplied.');
        if (!cm.isAuthorized()) throw new cm.JJError('JJ_NOT_AUTHORIZED', 'You are not authorized to run Transfer to Inspection.');
        if (!ALLOWED_FORMS.includes(getFormId(irId))) throw new cm.JJError('JJ_FORM_NOT_ALLOWED', 'Transfer to Inspection is not available for this form.');

        if (request.method === 'GET') {
          response.writePage(buildPreview(irId));
          return;
        }
        if (request.parameters.custpage_action === 'reset') {
          cm.resetStuck(irId);
          response.writePage(buildPreview(irId));
          return;
        }
        response.writePage(buildResult(irId, cm.processReceipt(irId)));
      } catch (e) {
        log.error('Suitelet error', e.message || e);
        response.writePage(buildError(irId, e));
      }
    };

    return { onRequest };
  });