const MIME_TYPES = {
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	bmp: 'image/bmp',
	tif: 'image/tiff',
	tiff: 'image/tiff',
	ico: 'image/x-icon',
	heif: 'image/heif',
	heic: 'image/heic',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
	avi: 'video/x-msvideo',
	wmv: 'video/x-ms-wmv',
	mkv: 'video/x-matroska',
	flv: 'video/x-flv',
	mpg: 'video/mpeg',
	mpeg: 'video/mpeg',
	ogv: 'video/ogg',
	'3gp': 'video/3gpp',
	'3g2': 'video/3gpp2',
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	ogg: 'audio/ogg',
	flac: 'audio/flac',
	aac: 'audio/aac',
	m4a: 'audio/mp4',
};

const INLINE_CONTENT_TYPES = new Set([
	...Object.values(MIME_TYPES),
	'image/vnd.microsoft.icon',
	'video/x-m4v',
	'audio/x-wav',
	'audio/webm',
]);

const FALLBACK_CONTENT_TYPE = 'application/octet-stream';
const IMAGE_INFO_FORMAT = 'json';
const IMAGE_INFO_CONTENT_TYPE = 'application/json';

const SECURITY_HEADERS = {
	'X-Content-Type-Options': 'nosniff',
	'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
};

function normalizeContentType(value) {
	return (value || '').split(';')[0].trim().toLowerCase();
}

function inferContentType(key) {
	const ext = key.split('.').pop()?.toLowerCase();
	return Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext] : FALLBACK_CONTENT_TYPE;
}

function contentTypeHeaders(object, key) {
	const stored = normalizeContentType(object.httpMetadata?.contentType);
	const type = INLINE_CONTENT_TYPES.has(stored) ? stored : inferContentType(key);
	if (type === FALLBACK_CONTENT_TYPE) {
		return { 'Content-Type': type, 'Content-Disposition': 'attachment' };
	}
	return { 'Content-Type': type };
}

function isExpectedTransformType(format, contentType) {
	const type = normalizeContentType(contentType);
	return format === IMAGE_INFO_FORMAT ? type === IMAGE_INFO_CONTENT_TYPE : INLINE_CONTENT_TYPES.has(type);
}

function parseRange(rangeHeader, totalSize) {
	const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
	if (!match) return null;
	const start = parseInt(match[1]);
	const end = match[2] ? parseInt(match[2]) : totalSize - 1;
	return { offset: start, length: end - start + 1 };
}

async function verifySig(key, sig, secret) {
	const encoder = new TextEncoder();
	const cryptoKey = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const signed = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(key));
	const expected = Array.from(new Uint8Array(signed))
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('');
	return sig === expected;
}

async function handleRequest(request, env) {
	const url = new URL(request.url);

	const key = decodeURIComponent(url.pathname.slice(1));
	if (!key) {
		return new Response('Missing key', { status: 400 });
	}

	const rawKey = key.startsWith('_raw/') ? key.slice(5) : null;
	const sig = url.searchParams.get('sig');
	if (!sig || !(await verifySig(rawKey ?? key, sig, env.SIGNING_SECRET))) {
		return new Response('Forbidden', { status: 403 });
	}

	if (rawKey !== null) {
		const object = await env.BUCKET.get(rawKey);
		if (!object) {
			return new Response('Not Found', { status: 404 });
		}
		return new Response(object.body, { headers: contentTypeHeaders(object, rawKey) });
	}

	const width = parseInt(url.searchParams.get('w') || '0');
	const height = parseInt(url.searchParams.get('h') || '0');
	const fit = url.searchParams.get('fit') || 'cover';
	const format = url.searchParams.get('format') || 'auto';
	const quality = parseInt(url.searchParams.get('q') || '85');
	const hasTransformParams = width || height || url.searchParams.has('format');

	const rangeHeader = request.headers.get('Range');

	if (rangeHeader) {
		const object = await env.BUCKET.head(key);
		if (!object) {
			return new Response('Not Found', { status: 404 });
		}

		const totalSize = object.size;
		const range = parseRange(rangeHeader, totalSize);
		if (!range) {
			return new Response('Invalid Range', { status: 416 });
		}

		const partialObject = await env.BUCKET.get(key, { range });
		if (!partialObject) {
			return new Response('Not Found', { status: 404 });
		}

		return new Response(partialObject.body, {
			status: 206,
			headers: {
				...contentTypeHeaders(object, key),
				'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${totalSize}`,
				'Content-Length': range.length.toString(),
				'Accept-Ranges': 'bytes',
				'Cache-Control': 'public, max-age=86400',
			},
		});
	}

	if (hasTransformParams) {
		const rawUrl = new URL(url.origin + '/_raw/' + encodeURIComponent(key));
		rawUrl.searchParams.set('sig', sig);

		const response = await fetch(rawUrl.toString(), {
			cf: {
				image: {
					width: width || undefined,
					height: height || undefined,
					fit,
					format,
					quality,
				},
			},
		});

		if (response.ok && isExpectedTransformType(format, response.headers.get('Content-Type'))) {
			const headers = new Headers(response.headers);
			headers.set('Cache-Control', 'public, max-age=86400');
			return new Response(response.body, {
				status: response.status,
				headers,
			});
		}
	}

	const object = await env.BUCKET.get(key);
	if (!object) {
		return new Response('Not Found', { status: 404 });
	}

	return new Response(object.body, {
		headers: {
			...contentTypeHeaders(object, key),
			'Accept-Ranges': 'bytes',
			'Cache-Control': 'public, max-age=86400',
			'Content-Length': object.size.toString(),
		},
	});
}

export default {
	async fetch(request, env) {
		const response = await handleRequest(request, env);
		for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
			response.headers.set(name, value);
		}
		return response;
	},
};
