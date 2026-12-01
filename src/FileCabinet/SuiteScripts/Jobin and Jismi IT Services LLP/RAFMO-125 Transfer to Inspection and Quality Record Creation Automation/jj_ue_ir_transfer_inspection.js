/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope SameAccount
 * @description Button, eligibility, status initialisation and lock after transfer.
 */
define(['N/ui/serverWidget', 'N/ui/message', 'N/runtime', 'N/error', './jj_cm_ir_transfer_inspection'],
  (serverWidget, message, runtime, error, cm) => {

    const beforeLoad = (context) => {
      if (context.type !== context.UserEventType.VIEW) return;
      if (runtime.executionContext !== runtime.ContextType.USER_INTERFACE) return;

      const status = String(context.newRecord.getValue({ fieldId: cm.F.IR_STATUS }) || '');
      const eligible = status === cm.XFER.PENDING || status === cm.XFER.FAILED;
      if (!eligible || !cm.isAuthorized()) return;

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
        context.newRecord.setValue({
          fieldId: cm.F.IR_STATUS,
          value: cm.receiptNeedsTransfer(context.newRecord) ? cm.XFER.PENDING : cm.XFER.NOT_REQUIRED
        });
        context.newRecord.setValue({ fieldId: cm.F.IR_ERROR, value: '' });
      }
    };

    return { beforeLoad, beforeSubmit };
  });