/**
 * @NApiVersion 2.1
 * @NScriptType ClientScript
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
 * Description : Client script for the Item Receipt button and the Transfer to Inspection Suitelet form.
 *               onTransfer: disables the button and opens the Suitelet preview for the Item Receipt.
 *               saveRecord: on the Suitelet form, asks for confirmation (transfer or reset) and blocks a second submit
 *               while the request is being processed.
 *               goBack: returns from the Suitelet to the Item Receipt record.
 * REVISION HISTORY :
 *
 * @version 1.0 RAFMO-125 : 2-December-2026 : Created the initial build by JJ0494
 * *********************************************************************************************************************************
 */
define(['N/url', 'N/currentRecord'], (url, currentRecord) => {

  let submitted = false;

  /**
   * @returns {void}
   */
  const pageInit = () => { /* required entry point */ };

  // Item Receipt button: open the Suitelet preview
  /**
   * @param {string|number} irId - Item Receipt internal ID
   * @returns {void}
   */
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
  /**
   * @returns {boolean} True to allow the submit, false to block it
   */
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
  /**
   * @returns {void}
   */
  const goBack = () => {
    const irId = currentRecord.get().getValue({ fieldId: 'custpage_jj_irid' });
    window.location.href = url.resolveRecord({ recordType: 'itemreceipt', recordId: irId });
  };

  return { pageInit, saveRecord, onTransfer, goBack };
});