// Deploy with Wrangler (`wrangler deploy`) or paste this file into the
// Cloudflare dashboard Worker editor. Set PROXY_BASE in index.html to its URL.

const ORIGIN_COOKIE = "__proxy_origin";
const METHODS = "GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD";

export default {
  async fetch(request) {
    const requestUrl = new URL(request.url);

    if (request.method === "OPTIONS") {
      return corsResponse(null, 204);
    }

    const targetParam = requestUrl.searchParams.get("__target");
    if (requestUrl.pathname === "/" && targetParam !== null) {
      let target;
      try {
        target = new URL(targetParam);
      } catch {
        return errorResponse("The target URL is not valid.");
      }

      if (!["http:", "https:"].includes(target.protocol) || !target.hostname) {
        return errorResponse("Only HTTP and HTTPS targets are supported.");
      }

      const location = `${requestUrl.origin}${target.pathname || "/"}${target.search}`;
      return redirectResponse(location, target.origin);
    }

    const boundOrigin = getCookie(request.headers.get("Cookie"), ORIGIN_COOKIE);
    if (!boundOrigin) {
      return errorResponse("No target site is bound. Open the proxy with a target URL.");
    }

    let origin;
    try {
      origin = new URL(decodeURIComponent(boundOrigin));
    } catch {
      return errorResponse("The saved target site is invalid.");
    }

    const targetUrl = new URL(`${origin.origin}${requestUrl.pathname}${requestUrl.search}`);
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      const lowerName = name.toLowerCase();
      if (
        lowerName === "host" ||
        lowerName === "forwarded" ||
        lowerName === "via" ||
        lowerName === "x-real-ip" ||
        lowerName === "x-client-ip" ||
        lowerName.startsWith("cf-") ||
        lowerName.startsWith("x-forwarded-")
      ) {
        continue;
      }
      headers.set(name, value);
    }

    if (request.headers.has("Referer")) {
      headers.set("Referer", `${origin.origin}/`);
    }
    if (request.headers.has("Origin")) {
      headers.set("Origin", origin.origin);
    }

    const init = {
      method: request.method,
      headers,
      redirect: "manual",
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
    }

    try {
      const response = await fetch(targetUrl, init);
      const responseHeaders = new Headers(response.headers);
      const location = responseHeaders.get("Location");
      const redirectTarget = location
        ? new URL(location, targetUrl)
        : null;

      rewriteSetCookies(response.headers, responseHeaders);
      if (redirectTarget) {
        responseHeaders.set(
          "Location",
          `${requestUrl.origin}${redirectTarget.pathname || "/"}${redirectTarget.search}${redirectTarget.hash}`,
        );
        if (redirectTarget.origin !== origin.origin) {
          responseHeaders.append(
            "Set-Cookie",
            cookieHeader(ORIGIN_COOKIE, redirectTarget.origin),
          );
        }
      }

      hardenResponseHeaders(responseHeaders);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      return corsResponse(`Proxy error: ${error.message}`, 502, "text/plain");
    }
  },
};

function getCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}

function cookieHeader(name, value) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Secure; SameSite=Lax`;
}

function redirectResponse(location, origin) {
  const headers = new Headers({
    Location: location,
    "Set-Cookie": cookieHeader(ORIGIN_COOKIE, origin),
  });
  hardenResponseHeaders(headers);
  return new Response(null, { status: 302, headers });
}

function rewriteSetCookies(source, destination) {
  const getSetCookie = source.getSetCookie?.bind(source);
  const cookies = getSetCookie ? getSetCookie() : [];
  if (!cookies.length) {
    const single = source.get("Set-Cookie");
    if (single) cookies.push(single);
  }
  if (!cookies.length) return;

  destination.delete("Set-Cookie");
  for (const cookie of cookies) {
    destination.append(
      "Set-Cookie",
      cookie.replace(/;\s*Domain\s*=[^;]*/gi, ""),
    );
  }
}

function hardenResponseHeaders(headers) {
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", METHODS);
  headers.set("Access-Control-Allow-Headers", "*");
  const headersToDelete = [];
  for (const [name, value] of headers) {
    const lowerName = name.toLowerCase();
    const isFrameAncestorsHeader =
      ["content-security-policy", "content-security-policy-report-only", "x-webkit-csp"].includes(
        lowerName,
      ) && value.toLowerCase().includes("frame-ancestors");
    if (
      lowerName === "x-frame-options" ||
      lowerName === "content-security-policy" ||
      lowerName === "content-security-policy-report-only" ||
      isFrameAncestorsHeader
    ) {
      headersToDelete.push(name);
    }
  }
  for (const name of headersToDelete) headers.delete(name);
}

function corsResponse(body, status, contentType = "text/html; charset=utf-8") {
  const headers = new Headers({ "Content-Type": contentType });
  hardenResponseHeaders(headers);
  return new Response(body, { status, headers });
}

function errorResponse(message) {
  return corsResponse(
    `<!doctype html><meta charset="utf-8"><title>Proxy error</title>` +
      `<body style="font:16px sans-serif;padding:2rem"><h1>Proxy error</h1>` +
      `<p>${escapeHtml(message)}</p></body>`,
    400,
  );
}

function escapeHtml(value) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ],
  );
}
