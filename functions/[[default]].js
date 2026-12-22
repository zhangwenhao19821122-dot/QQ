const ORIGIN = "https://qq.com-hk.workers.dev";
const ORIGIN_URL = new URL(ORIGIN);

export default {
  async fetch(request) {
    const incomingUrl = new URL(request.url);
    const targetUrl = new URL(
      incomingUrl.pathname + incomingUrl.search,
      ORIGIN_URL
    );

    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("content-length");
    headers.delete("connection");
    headers.delete("accept-encoding");

    headers.set("X-Forwarded-Host", incomingUrl.host);
    headers.set("X-Forwarded-Proto", incomingUrl.protocol.replace(":", ""));

    const method = request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD";
    const body = hasBody ? await request.arrayBuffer() : undefined;

    let originResponse;
    try {
      originResponse = await fetch(targetUrl.toString(), {
        method,
        headers,
        body,
        redirect: "manual"
      });
    } catch (err) {
      return new Response(JSON.stringify({
        error: "Upstream fetch failed",
        detail: String(err),
        target: targetUrl.toString()
      }), {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" }
      });
    }

    const responseHeaders = new Headers(originResponse.headers);
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");
    responseHeaders.delete("transfer-encoding");

    const location = responseHeaders.get("Location");
    if (location && location.startsWith(ORIGIN_URL.origin)) {
      responseHeaders.set(
        "Location",
        incomingUrl.origin + location.slice(ORIGIN_URL.origin.length)
      );
    }

    const setCookie = responseHeaders.get("Set-Cookie");
    if (setCookie) {
      responseHeaders.set(
        "Set-Cookie",
        setCookie.replace(/Domain=qq\.com-hk\.workers\.dev;?/gi, "")
      );
    }

    return new Response(originResponse.body, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: responseHeaders
    });
  }
};
