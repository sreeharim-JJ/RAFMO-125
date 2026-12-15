/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope SameAccount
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
 * Description : Item Receipt user event script that controls the Transfer to Inspection button, status initialisation and record lock.
 *               On view (beforeLoad) it adds the "Transfer to Inspection" button for authorized users when the status is
 *               Pending or Failed and the Item Receipt uses form 355 or 357, and shows the last error on the form when the status is Failed.
 *               On create / copy / edit (beforeSubmit) it checks the received lines against Class Routing and sets the
 *               transfer status to Pending or Not Required. Statuses Processing, Transferred and Failed are kept as they are.
 *               A routing lookup problem never blocks the receipt save; it is written to the Execution Log.         
 * REVISION HISTORY :
 *
 * @version 1.0 RAFMO-125 : 2-December-2026 : Created the initial build by JJ0494
 * *********************************************************************************************************************************
 */
define(['N/ui/serverWidget', 'N/ui/message', 'N/runtime', 'N/error', 'N/log', 'N/search', './jj_cm_ir_transfer_inspection'],
  (serverWidget, message, runtime, error, log, search, cm) => {

    // The Transfer to Inspection button is only available on these Item Receipt forms
    const ALLOWED_FORMS = [355, 357];

    /**
     * @param {Object} context - User event context
     * @param {Record} context.newRecord - Item Receipt being viewed
     * @param {Form} context.form - Item Receipt form
     * @param {string} context.type - Event type
     * @returns {void}
     */
    const beforeLoad = (context) => {
      if (context.type !== context.UserEventType.VIEW) return;
      if (runtime.executionContext !== runtime.ContextType.USER_INTERFACE) return;

      const status = String(context.newRecord.getValue({ fieldId: cm.F.IR_STATUS }) || '');
      const eligible = status === cm.XFER.PENDING || status === cm.XFER.FAILED;
      const authorized = cm.isAuthorized();

      // Read the form from the saved Item Receipt
      let formId = '';
      try {
        const r = search.lookupFields({
          type: search.Type.ITEM_RECEIPT,
          id: context.newRecord.id,
          columns: ['customform']
        });
        formId = r.customform && r.customform.length ? String(r.customform[0].value) : '';
      } catch (e) {
        log.error('Form lookup failed', e.message || e);
      }
      log.debug('Form ID:', formId);

      // Check the form is one of the allowed forms
      const allowedForm = ALLOWED_FORMS.includes(Number(formId));

      if (!eligible || !authorized || !allowedForm) {
        let statusText = '';
        try { statusText = context.newRecord.getText({ fieldId: cm.F.IR_STATUS }); } catch (e) { /* log only */ }
        log.audit('Transfer button hidden', JSON.stringify({
          irId: context.newRecord.id, statusValue: status, statusText,
          expectedPendingId: cm.XFER.PENDING, expectedFailedId: cm.XFER.FAILED,
          eligible, authorized, formId, allowedForm, role: runtime.getCurrentUser().role
        }));
        return;
      }

      if (status === cm.XFER.FAILED) {
        try {
          context.form.addPageInitMessage({
            type: message.Type.ERROR,
            title: 'Transfer to Inspection failed',
            message: String(context.newRecord.getValue({ fieldId: cm.F.IR_ERROR }) || 'See the error field.').replace(/\n/g, '<br>')
          });
        } catch (e) { /* message is optional */ }
      }

      context.form.clientScriptModulePath = './jj_cs_ir_transfer_inspection.js';
      context.form.addButton({
        id: 'custpage_jj_btn_transfer',
        label: 'Transfer to Inspection',
        functionName: `onTransfer(${context.newRecord.id})`
      });
    };

    /**
     * @param {Object} context - User event context
     * @param {Record} context.newRecord - Item Receipt being saved
     * @param {Record} context.oldRecord - Item Receipt before the change
     * @param {string} context.type - Event type
     * @returns {void}
     */
    const beforeSubmit = (context) => {
      const T = context.UserEventType;
      const ctxType = runtime.executionContext;
      const fromEngine = ctxType === runtime.ContextType.SUITELET || ctxType === runtime.ContextType.MAP_REDUCE;

      // Lock after transfer
      if ((context.type === T.EDIT || context.type === T.DELETE) && !fromEngine && !cm.isAdmin()) {
        const old = String(context.oldRecord.getValue({ fieldId: cm.F.IR_STATUS }) || '');
        if (old === cm.XFER.TRANSFERRED || old === cm.XFER.PROCESSING) {
          throw error.create({
            name: 'JJ_IR_LOCKED',
            message: 'This Item Receipt is locked because it is transferred or being processed.',
            notifyOff: true
          });
        }
      }

      // Initialise the transfer status
      if (context.type === T.CREATE || context.type === T.COPY || context.type === T.EDIT) {
        let current = String(context.newRecord.getValue({ fieldId: cm.F.IR_STATUS }) || '');
        if (context.type === T.COPY) current = '';
        const keep = [cm.XFER.PROCESSING, cm.XFER.TRANSFERRED, cm.XFER.FAILED];
        if (keep.includes(current)) return;
        let needs;
        try {
          needs = cm.receiptNeedsTransfer(context.newRecord);
        } catch (e) {
          // Do not block the receipt because of a routing lookup problem; the error is in the Execution Log.
          log.error('Transfer status check failed', e.message || e);
          return;
        }
        const next = needs ? cm.XFER.PENDING : cm.XFER.NOT_REQUIRED;
        log.audit('IR transfer status set', `${context.type}: "${current}" -> "${next}" (${needs ? 'Pending' : 'Not required'})`);
        context.newRecord.setValue({ fieldId: cm.F.IR_STATUS, value: next });
        context.newRecord.setValue({ fieldId: cm.F.IR_ERROR, value: '' });
      }
    };

    return { beforeLoad, beforeSubmit };
  });