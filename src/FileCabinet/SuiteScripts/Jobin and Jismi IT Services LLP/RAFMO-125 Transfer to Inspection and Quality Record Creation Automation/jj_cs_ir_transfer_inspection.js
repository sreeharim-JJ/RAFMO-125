/**
 * @NApiVersion 2.1
 * @NScriptType ClientScript
 * @NModuleScope SameAccount
 */
define(['N/url', 'N/currentRecord'], (url, currentRecord) => {

  let submitted = false;

  const pageInit = () => { /* required entry point */ };

  // Item Receipt button: open the Suitelet preview
  const onTransfer = (irId) => {
    const btn = document.getElementById('custpage_jj_btn_transfer');
    if (btn) btn.disabled = true;
    window.location.href = url.resolveScript({
      scriptId: 'customscript_jj_sl_ir_transfer_inspectio',
      deploymentId: 'customdeploy_jj_sl_ir_transfer_inspectio',
      params: { irId }
    });
  };

  // Suitelet form: confirm once and block a second submit
  const saveRecord = () => {
    const rec = currentRecord.get();
    if (!rec.getField({ fieldId: 'custpage_jj_irid' })) return true; // not the Suitelet form
    if (submitted) {
      alert('The request is already being processed. Please wait.');
      return false;
    }
    const action = rec.getValue({ fieldId: 'custpage_action' });
    const text = action === 'reset'
      ? 'Reset the stuck Processing status to Failed?'
      : 'Transfer the stock to the inspection location(s) now?';
    if (!window.confirm(text)) return false;
    submitted = true;
    return true;
  };

  // Suitelet form: Back button
  const goBack = () => {
    const irId = currentRecord.get().getValue({ fieldId: 'custpage_jj_irid' });
    window.location.href = url.resolveRecord({ recordType: 'itemreceipt', recordId: irId });
  };

  return { pageInit, saveRecord, onTransfer, goBack };
});