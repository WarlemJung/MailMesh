/** Native modal dialog: focus trapping, Escape cancellation, no secret persistence. */
const dialog=()=>document.getElementById('confirm-dialog') as HTMLDialogElement;
let pending=false;
export function dismissConfirmation(){if(dialog().open)dialog().close('cancel');}
export function confirmAction(message:string, expected?:string):Promise<boolean>{
  const modal=dialog();
  if(modal.open||pending)return Promise.resolve(false);
  const input=document.getElementById('confirm-input') as HTMLInputElement;
  const accept=document.getElementById('confirm-accept') as HTMLButtonElement;
  document.getElementById('confirm-message')!.textContent=message;
  document.getElementById('confirm-typed')!.hidden=expected===undefined;
  input.value='';accept.disabled=expected!==undefined;modal.returnValue='';
  const update=()=>{accept.disabled=expected!==undefined&&input.value!==expected;};
  input.addEventListener('input',update);pending=true;
  return new Promise(resolve=>{
    modal.addEventListener('close',()=>{
      pending=false;input.removeEventListener('input',update);
      const result=modal.returnValue==='accept'&&(expected===undefined||input.value===expected);
      input.value='';accept.disabled=false;document.getElementById('confirm-message')!.textContent='';
      resolve(result);
    },{once:true});
    modal.showModal();
  });
}
