const ORIGIN = "https://qq.com-hk.workers.dev";
const ORIGIN_URL = new URL(ORIGIN);

export async function onRequest({ request }) {
  const incomingUrl = new URL(request.url);
  const targetUrl = new URL(
    incomingUrl.pathname + incomingUrl.search,
    ORIGIN_URL
  );

  const headers = new Headers(request.headers);

  // 清理与目标域名冲突的头
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("connection");
  headers.delete("accept-encoding");

  // 传递真实访问来源
  headers.set("X-Forwarded-Host", incomingUrl.host);
  headers.set("X-Forwarded-Proto", incomingUrl.protocol.replace(":", ""));

  const method = request.method.toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  let body;
  if (hasBody) {
    // 兼容文字、JSON、图片 multipart 上传
    body = await request.arrayBuffer();
  }

  let originResponse;
  try {
    originResponse = await fetch(targetUrl.toString(), {
      method,
      headers,
      body,
      redirect: "manual"
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: "Upstream fetch failed",
        detail: String(err),
        target: targetUrl.toString()
      }),
      {
        status: 502,
        headers: { "content-type": "application/json; charset=utf-8" }
      }
    );
  }

  const responseHeaders = new Headers(originResponse.headers);

  // 防止压缩/长度头与运行时解压后不一致
  responseHeaders.delete("content-encoding");
  responseHeaders.delete("content-length");
  responseHeaders.delete("transfer-encoding");

  // 重写 Location 重定向
  const location = responseHeaders.get("Location");
  if (location && location.startsWith(ORIGIN_URL.origin)) {
    responseHeaders.set(
      "Location",
      incomingUrl.origin + location.slice(ORIGIN_URL.origin.length)
    );
  }

  // 清理 Cookie 的 Domain（避免带 workers.dev 域名）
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
