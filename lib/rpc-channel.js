// RPC channel copied from dsh-pause 0.1.4 (MIT, src/rpc-channel.ts, Copyright (c) 2026 betterer),
// comments translated. Changed here: lower body limit; a non-object JSON body gets the
// bad-request envelope instead of throwing.

/** Allowed characters in an endpoint path segment, as in DSH's ENDPOINT_SEGMENT_PATTERN. */
const SEGMENT = /^[A-Za-z0-9_$.-]+$/;
/** Request body limit. This channel only carries small JSON payloads. */
const MAX_BODY_BYTES = 65536;
/** The only accepted content-type, as in DSH's envelope contract. */
const JSON_MIME = "application/json";
/** Marks an oversized body; serve() decides how to answer and disconnect. */
var PayloadTooLargeError = class extends Error {};
/**
* Mount an RPC channel. Skipped when webServer or connection is missing.
* @param ctx - plugin context.
* @param channel - absolute channel prefix, e.g. /dsh-delegation-mode.
* @param handler - endpoint handler.
* @param options - mount options; only the body limit for now.
*/
function mountRpcChannel(ctx, channel, handler, options = {}) {
	const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
	ctx.inject(["connection", "webServer"], (raw) => {
		const scope = raw;
		scope.effect(() => scope.webServer.register({
			kind: "prefix",
			path: channel,
			handler: (req, res) => serve(scope.connection, channel, handler, maxBodyBytes, req, res)
		}), `${channel}: rpc channel`);
	});
}
/**
* Serve one HTTP request: trust and auth, endpoint parsing, envelope checks, reply.
* @param connection - connection service, used for the trust check.
* @param channel - this channel prefix.
* @param handler - endpoint handler.
* @param maxBodyBytes - body size limit in bytes.
* @param req - node request.
* @param res - node response.
*/
async function serve(connection, channel, handler, maxBodyBytes, req, res) {
	const rejection = connection.requestRejection(req);
	if (rejection !== void 0) {
		res.writeHead(rejection);
		res.end(rejection === 401 ? "unauthorized" : "forbidden");
		return;
	}
	if (req.method !== "POST") return missing(res);
	const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
	const prefix = `${channel}/`;
	if (!pathname.startsWith(prefix)) return missing(res);
	const endpoint = pathname.slice(prefix.length);
	if (!endpoint.split("/").every((part) => part !== "" && part !== "." && part !== ".." && SEGMENT.test(part))) return missing(res);
	if (!isJsonContentType(req)) {
		res.writeHead(415);
		res.end("unsupported media type");
		return;
	}
	const declared = Number(req.headers["content-length"]);
	if (Number.isFinite(declared) && declared > maxBodyBytes) return tooLarge(req, res);
	let raw;
	try {
		raw = await readBody(req, maxBodyBytes);
	} catch (error) {
		if (error instanceof PayloadTooLargeError) return tooLarge(req, res);
		res.writeHead(400);
		res.end("body read failed");
		return;
	}
	let message;
	try {
		message = JSON.parse(raw);
	} catch (error) {
		res.writeHead(400);
		res.end("body is not JSON");
		return;
	}
	// `null`, arrays and other non-objects get the bad-request envelope below, not a throw.
	if (message === null || typeof message !== "object" || Array.isArray(message)) message = {};
	const rpcId = typeof message.rpcId === "string" ? message.rpcId : "invalid-request";
	if (message.type !== "client-request" || typeof message.method !== "string") return reply(res, rpcId, {
		ok: false,
		error: {
			code: "gateway/bad-request",
			message: "invalid client-request message",
			details: {}
		}
	});
	if (message.method !== endpoint) return reply(res, rpcId, {
		ok: false,
		error: {
			code: "gateway/bad-request",
			message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`,
			details: {}
		}
	});
	const controller = new AbortController();
	const onClose = () => {
		controller.abort(/* @__PURE__ */ new Error("client disconnected"));
	};
	res.on("close", onClose);
	let result;
	try {
		result = await handler(endpoint, message.payload, controller.signal);
	} catch (error) {
		result = {
			ok: false,
			error: {
				code: "internal",
				message: error instanceof Error ? error.message : String(error),
				details: {}
			}
		};
	} finally {
		res.off("close", onClose);
	}
	reply(res, rpcId, result);
}
/** 404 for a wrong path or method, like an unclaimed DSH endpoint. */
function missing(res) {
	res.writeHead(404);
	res.end("not found");
}
/** Write a server-response envelope. */
function reply(res, rpcId, result) {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify({
		type: "server-response",
		rpcId,
		result
	}));
}
/** Send 413 before destroying the socket; the other way round the 413 is never sent. */
function tooLarge(req, res) {
	res.writeHead(413, { connection: "close" });
	res.end("payload too large");
	req.destroy();
}
/** content-type must be application/json; parameters such as charset are ignored. */
function isJsonContentType(req) {
	const header = req.headers["content-type"];
	if (typeof header !== "string") return false;
	const mime = header.split(";", 1)[0];
	return mime !== void 0 && mime.trim().toLowerCase() === JSON_MIME;
}
/**
* Read the body up to the limit; throws PayloadTooLargeError past it.
* @param req - node request.
* @param maxBodyBytes - body size limit in bytes.
*/
async function readBody(req, maxBodyBytes) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		size += buffer.length;
		if (size > maxBodyBytes) throw new PayloadTooLargeError("rpc channel: request body exceeds limit");
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

export { mountRpcChannel };
