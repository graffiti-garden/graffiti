/**
 * Restore the application's query and fragment only on the original return page.
 */
export function restoreReturnUrl(callback: URL, returnUrl: string) {
  const original = new URL(returnUrl);
  if (
    callback.origin === "null" ||
    callback.origin !== original.origin ||
    callback.pathname !== original.pathname
  ) return false;
  window.history.replaceState(window.history.state, "", returnUrl);
  return true;
}

/**
 * In Node, the provider returns to a short-lived loopback listener while the
 * original process waits. Browser clients navigate away and resume on return.
 */
export async function loginWithBrowser<T>(
  destination: (returnUrl: URL) => URL,
  finish: (callback: URL) => Promise<T>,
): Promise<T> {
  const { createServer } = await import("node:http").catch(() => {
    throw new Error("Interactive login requires a browser or Node.js.");
  });
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const returnUrl = new URL(`http://[::1]:${address.port}/`);
    const redirect = destination(returnUrl);
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Login timed out")), 5 * 60_000);
      server.once("close", () => clearTimeout(timer));
      let receiving = false;
      server.on("request", async (request, response) => {
        const callback = new URL(request.url ?? "/", returnUrl);
        if (receiving || request.method !== "GET" || callback.pathname !== "/") {
          response.writeHead(404).end();
          return;
        }
        receiving = true;
        try {
          const result = await finish(callback);
          response.end("You may now close this window.", () => resolve(result));
        } catch (error) {
          response.writeHead(400).end("Could not complete login.", () => reject(error));
        }
      });
      console.log("Please open the following URL in your browser:");
      console.log(redirect.href);
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
