import { createRecoveryCode } from "./owner-authorization";

/** Used by authorization when this browser partition has no recovery credential. */
export function askRecoveryCode(allowCreate: boolean): Promise<string> {
  // The guard normally hides its iframe. Only visibility is signalled to the
  // embedding page. All credential input stays in this document.
  function showFrame(visible: boolean) {
    if (window.parent !== window) window.parent.postMessage({ type: "graffiti-guard:set-visible", visible }, "*");
  }
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-label", "Graffiti account recovery");
  const label = document.createElement("label");
  label.textContent = "Graffiti account recovery code";
  const code = document.createElement("textarea");
  code.autocomplete = "off";
  code.spellcheck = false;
  label.append(document.createElement("br"), code);
  const help = document.createElement("p");
  help.textContent = "Enter your saved code to recover your bucket exports.";
  const use = document.createElement("button");
  use.textContent = "Use recovery code";
  const cancel = document.createElement("button");
  cancel.textContent = "Cancel";
  dialog.append(label, help, use, cancel);
  if (allowCreate) {
    const generate = document.createElement("button");
    generate.textContent = "Create a code for a new account";
    generate.onclick = async () => {
      code.value = await createRecoveryCode();
      code.readOnly = true;
      code.focus();
      code.select();
      help.textContent = "Save this code in your password manager. You need it to export from a new browser or device.";
      use.textContent = "I saved my recovery code";
      generate.remove();
    };
    dialog.append(generate);
  }
  document.body.append(dialog);
  return new Promise((resolve, reject) => {
    dialog.onclose = () => {
      dialog.remove();
      showFrame(false);
      if (dialog.returnValue === "use") resolve(code.value.trim());
      else reject(new Error("Account recovery cancelled"));
    };
    cancel.onclick = () => dialog.close();
    use.onclick = () => { if (code.value.trim()) dialog.close("use"); };
    dialog.showModal();
    showFrame(true);
    code.focus();
  });
}
