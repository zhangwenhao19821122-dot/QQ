const ORIGIN = "https://qq.com-hk.workers.dev";
const ORIGIN_URL = new URL(ORIGIN);

export async function onRequest({ request }) {
  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(
    incomingUrl.pathname + incomingUrl.search,
    ORIGIN_URL
  );

  const headers = new Headers(request.headers);
  headers.set("Host", ORIGIN_URL.host);
  headers.set("Origin", ORIGIN_URL.origin);
  headers.set("Referer", ORIGIN_URL.origin + "/");
  headers.set("X-Forwarded-Host", incomingUrl.host);
  headers.set("X-Forwarded-Proto", incomingUrl.protocol.replace(":", ""));

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const proxyRequest = new Request(targetUrl.toString(), {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  });

  const originResponse = await fetch(proxyRequest);
  const responseHeaders = new Headers(originResponse.headers);

  // 把源站返回的重定向地址改写回当前域名，避免跳回 workers.dev
  const location = responseHeaders.get("Location");
  if (location && location.startsWith(ORIGIN_URL.origin)) {
    responseHeaders.set(
      "Location",
      incomingUrl.origin + location.slice(ORIGIN_URL.origin.length)
    );
  }

  // 移除可能限制嵌入或缓存实时消息的响应头
  responseHeaders.delete("Content-Security-Policy-Report-Only");
  if (incomingUrl.pathname.startsWith("/api")) {
    responseHeaders.set("Cache-Control", "no-store");
  }

  return new Response(originResponse.body, {
    status: originResponse.status,
    statusText: originResponse.statusText,
    headers: responseHeaders,
  });
}
