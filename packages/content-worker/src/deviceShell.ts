// Every published revision runs on its own d-UUID origin. No Raft API or ticket is exposed.
export function deviceShell(
  request: Request,
  env: { CONTENT_DOMAIN?: string; APP_ORIGIN?: string },
) {
  const url = new URL(request.url);
  if (!/^d-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\./.test(url.hostname))
    return null;
  const parent = env.APP_ORIGIN;
  if (
    !parent ||
    !env.CONTENT_DOMAIN ||
    url.host.slice(39) !== env.CONTENT_DOMAIN ||
    url.pathname !== "/_raft/device" ||
    request.method !== "GET"
  )
    return new Response(null, { status: 404 });
  if (
    new URL(parent).origin !== parent ||
    !/^https:\/\/|^http:\/\/localhost(:\d+)?$/.test(parent)
  )
    return new Response(null, { status: 403 });
  return new Response(
    `<!DOCTYPE html><meta charset="utf-8"><script>
    const trusted=${JSON.stringify(parent)};
    function accept(event){
      if(event.origin!==trusted || event.source!==parent || parent===window || event.data?.kind!=='device-html' || typeof event.data.html!=='string')return;
      removeEventListener('message',accept);
      document.open();document.write(event.data.html);document.close();
    }
    addEventListener('message',accept);
    parent.postMessage('device-ready',trusted);
  </script>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:* ws://127.0.0.1:* ws://localhost:* wss://127.0.0.1:* wss://localhost:*; frame-ancestors ${parent}; base-uri 'none'; form-action 'none'; worker-src 'none'`,
        "Permissions-Policy":
          "serial=(self),camera=(),microphone=(),geolocation=(),usb=(),hid=()",
      },
    },
  );
}
