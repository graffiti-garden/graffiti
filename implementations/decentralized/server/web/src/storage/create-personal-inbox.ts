import { generateInboxCredential } from "../../../../client/src/1-services/personal-inbox-auth";
import { fetchFromSelf } from "../globals";

/** The account portal provisions the public ID. The owner keeps the private file. */
export async function createPersonalInbox() {
    const { serviceId, recovery } = await generateInboxCredential();
    const dialog = document.createElement("dialog");
    const message = document.createElement("p");
    message.textContent = "Save your personal inbox recovery file. You’ll need it to read messages on a new device.";
    const download = document.createElement("a");
    download.textContent = "Save recovery file";
    download.download = "graffiti-personal-inbox-key.json";
    download.href = URL.createObjectURL(new Blob([recovery], { type: "application/json" }));
    const create = document.createElement("button");
    create.textContent = "Create personal inbox";
    create.disabled = true;
    download.onclick = () => { create.disabled = false; };
    dialog.append(message, download, create);
    document.body.append(dialog);
    try {
        await new Promise<void>((resolve, reject) => {
            create.onclick = () => resolve();
            dialog.oncancel = () => reject(new Error("Personal inbox setup cancelled"));
            dialog.showModal();
        });
        return await fetchFromSelf("/app/service-instances/inbox/create", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ serviceId }),
        });
    } finally {
        dialog.remove();
        URL.revokeObjectURL(download.href);
    }
}
