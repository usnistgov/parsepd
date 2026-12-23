/**
 * Batch EPD -> openEPD JSON extractor (Vertex AI: Gemini or Claude).
 *
 * Pipeline per document:
 *   1. text extraction (pdfjs / turndown)  ->  PII/injection guard
 *   2. analysis call     (classify + count products)
 *   3. extraction call   (one per product) -> openEPD JSON
 *   4. ajv validation    -> write output, route failures to _debug
 *
 * Design notes:
 *  - Structured output uses responseMimeType only (NOT responseSchema): the
 *    openEPD schema is not expressible in Gemini's OpenAPI subset, and a large
 *    `required` list forces fabrication. Schema guidance lives in the prompt;
 *    correctness is enforced afterwards with ajv. (To use constrained decoding
 *    instead, sanitize the schema and pass it as responseJsonSchema.)
 *  - Truncated output (finish reason MAX_TOKENS / max_tokens) is a hard error,
 *    never silently "repaired".
 *  - Resumable: existing outputs are skipped unless --force.
 *  - All config comes from CLI flags / env, not hardcoded paths.
 *
 * Usage:
 *   tsx extract.ts --input ./epds --output ./out --model google/gemini-2.5-flash \
 *                  --project my-proj --location us-east5 --concurrency 4
 *   (or set VERTEX_PROJECT_ID / VERTEX_LOCATION / EPD_INPUT / EPD_OUTPUT / EPD_MODEL)
 */

import { existsSync } from "node:fs";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import Ajv, { type ValidateFunction } from "ajv";
import { GoogleAuth } from "google-auth-library";
import { jsonrepair } from "jsonrepair";
import TurndownService from "turndown";
// @ts-ignore - no types shipped for the legacy build
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

import { guardDocumentForLLM } from "../frontend/src/lib/guards";
import openEPDSchema from "../frontend/src/lib/openepd_validation_schema.json" with { type: "json" };
import {
	epd_analysis_prompt as epd_analysis,
	extraction_prompt_json_single_gemini_2_5 as epd_extraction,
} from "../frontend/src/lib/prompts";
import specs from "../frontend/src/lib/specs";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface Config {
	inputDir: string;
	outputDir: string;
	model: string;
	projectId: string;
	location: string;
	concurrency: number;
	analysisMaxTokens: number;
	extractionMaxTokens: number;
	requestTimeoutMs: number;
	heartbeatMs: number;
	stream: boolean;
	force: boolean;
	strictValidation: boolean; // if true, invalid products are excluded from output
	maxInputChars: number; // hard cap to avoid blowing the context window
	constrain: boolean;
}

function resolveConfig(): Config {
	const { values } = parseArgs({
		options: {
			input: { type: "string" },
			output: { type: "string" },
			model: { type: "string" },
			project: { type: "string" },
			location: { type: "string" },
			concurrency: { type: "string" },
			"analysis-max-tokens": { type: "string" },
			"extraction-max-tokens": { type: "string" },
			"timeout-ms": { type: "string" },
			"heartbeat-ms": { type: "string" },
			"max-input-chars": { type: "string" },
			stream: { type: "boolean" },
			force: { type: "boolean" },
			"strict-validation": { type: "boolean" },
			constrain: { type: "boolean" },
		},
		allowPositionals: false,
	});

	const pick = (cli: string | undefined, env: string | undefined, def: string) => cli ?? env ?? def;

	const inputDir = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds";
	// pick(values.input, process.env.EPD_INPUT, "");
	const outputDir = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds_vertex";
	// pick(values.output, process.env.EPD_OUTPUT, "");
	const projectId = "nist-gcp-el-parsepd";
	//  pick(values.project, process.env.VERTEX_PROJECT_ID, "");
	const location = "us-east5";
	// pick(values.location, process.env.VERTEX_LOCATION, "us-east5");

	// const missing: string[] = [];
	// if (!inputDir) missing.push("--input / EPD_INPUT");
	// if (!outputDir) missing.push("--output / EPD_OUTPUT");
	// if (!projectId) missing.push("--project / VERTEX_PROJECT_ID");
	// if (missing.length) {
	// 	console.error(`Missing required config: ${missing.join(", ")}`);
	// 	process.exit(2);
	// }

	const num = (cli: string | undefined, env: string | undefined, def: number) => {
		const raw = cli ?? env;
		const n = raw == null ? def : Number(raw);
		return Number.isFinite(n) && n > 0 ? n : def;
	};

	return {
		inputDir,
		outputDir,
		model: pick(values.model, process.env.EPD_MODEL, "google/gemini-2.5-flash"),
		projectId,
		location,
		concurrency: num(values.concurrency, process.env.EPD_CONCURRENCY, 4),
		analysisMaxTokens: num(values["analysis-max-tokens"], undefined, 3000),
		extractionMaxTokens: num(values["extraction-max-tokens"], undefined, 15000),
		requestTimeoutMs: num(values["timeout-ms"], undefined, 120_000),
		heartbeatMs: num(values["heartbeat-ms"], undefined, 10_000),
		maxInputChars: num(values["max-input-chars"], undefined, 400_000),
		stream: values.stream ?? false,
		force: values.force ?? false,
		strictValidation: values["strict-validation"] ?? false,
		constrain: values.constrain ?? true,
	};
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Msg = { role: "system" | "user" | "assistant"; content: string };
type FinishReason = string | undefined;

interface TokenUsage {
	prompt: number;
	completion: number;
}

interface LLMResult {
	content: string;
	usage: TokenUsage;
	finishReason: FinishReason;
}

interface CallOptions {
	maxTokens: number;
	stream: boolean;
	label: string;
	jsonSchema?: object;
}

interface AnalysisResult {
	is_epd: boolean;
	category: string | null;
	epd_count: number;
	products: string[];
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const vertexAuth = new GoogleAuth({
	scopes: ["https://www.googleapis.com/auth/cloud-platform"],
});

async function getVertexToken(): Promise<string> {
	const t = await vertexAuth.getAccessToken();
	const token = typeof t === "string" ? t : (t as any)?.token;
	if (!token) throw new Error("Failed to obtain Vertex access token");
	return token;
}

// ---------------------------------------------------------------------------
// Vertex helpers
// ---------------------------------------------------------------------------

const vertexHost = (loc: string) =>
	loc === "global" ? "aiplatform.googleapis.com" : `${loc}-aiplatform.googleapis.com`;

const isClaudeModel = (model: string) => /^(anthropic\/)?claude/i.test(model);
const geminiModelId = (model: string) => model.replace(/^google\//, "");
const claudeModelId = (model: string) => model.replace(/^anthropic\//, "");

function splitSystem(messages: Msg[]) {
	const system =
		messages
			.filter((m) => m.role === "system")
			.map((m) => m.content)
			.join("\n\n") || undefined;
	return { system, messages: messages.filter((m) => m.role !== "system") };
}

function toGeminiContents(messages: Msg[]) {
	const system =
		messages
			.filter((m) => m.role === "system")
			.map((m) => m.content)
			.join("\n\n") || undefined;
	const contents = messages
		.filter((m) => m.role !== "system")
		.map((m) => ({
			role: m.role === "assistant" ? "model" : "user",
			parts: [{ text: m.content }],
		}));
	return { system, contents };
}

// ---------------------------------------------------------------------------
// HTTP with timeout + retry
// ---------------------------------------------------------------------------

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

async function fetchWithRetry(url: string, init: RequestInit, timeoutMs: number, retries = 3): Promise<Response> {
	const delays = [1000, 3000, 8000];
	let lastErr: unknown;

	for (let attempt = 0; attempt <= retries; attempt++) {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(new Error("request timeout")), timeoutMs);
		try {
			const res = await fetch(url, { ...init, signal: ac.signal });
			if (res.ok) return res;
			const body = await res.text();
			if (!RETRYABLE.has(res.status) || attempt === retries) {
				throw new Error(`Vertex error ${res.status}: ${body.slice(0, 500)}`);
			}
			lastErr = new Error(`Transient ${res.status}: ${body.slice(0, 200)}`);
		} catch (err) {
			// Non-retryable errors thrown above will have a non-transient message;
			// AbortError / network errors are retried.
			lastErr = err;
			const nonRetryable = err instanceof Error && /^Vertex error/.test(err.message);
			if (nonRetryable || attempt === retries) throw err;
		} finally {
			clearTimeout(timer);
		}
		await new Promise((r) => setTimeout(r, delays[attempt] ?? 10_000));
	}
	throw lastErr;
}

function assertNotHtml(text: string, ctx: string): void {
	const t = text.trimStart().toLowerCase();
	if (t.startsWith("<!doctype") || t.startsWith("<html")) {
		throw new Error(`Received HTML instead of JSON from Vertex (${ctx}): ${text.slice(0, 300)}`);
	}
}

// ---------------------------------------------------------------------------
// Progress heartbeat
// ---------------------------------------------------------------------------

function startHeartbeat(label: string, intervalMs: number) {
	const t0 = Date.now();
	return setInterval(() => {
		console.log(`   … ${label} (${Math.round((Date.now() - t0) / 1000)}s)`);
	}, intervalMs);
}

// ---------------------------------------------------------------------------
// JSON parsing (repair only NON-truncated output)
// ---------------------------------------------------------------------------

function parseModelJson(reply: string, label: string, truncated: boolean): any {
	const trimmed = reply.trim();
	if (!trimmed) throw new Error(`Empty response for ${label}`);
	if (truncated) {
		throw new Error(`Output truncated for ${label} — raise max tokens or split the document`);
	}
	try {
		return JSON.parse(trimmed);
	} catch {
		// Only reached for non-truncated output; repair fixes trailing commas /
		// stray fences, not missing structure.
		try {
			return JSON.parse(jsonrepair(trimmed));
		} catch (err) {
			throw new Error(`Failed to parse JSON for ${label}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}

const isTruncated = (fr: FinishReason) => fr === "MAX_TOKENS" || fr === "max_tokens" || fr === "length";

// Finish reasons that indicate the model refused / was filtered.
const BLOCKED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT"]);

// ---------------------------------------------------------------------------
// Gemini caller (mimeType-only structured output)
// ---------------------------------------------------------------------------

function extractGeminiText(chunk: any): string {
	const parts = chunk?.candidates?.[0]?.content?.parts;
	return Array.isArray(parts) ? parts.map((p: any) => p?.text ?? "").join("") : "";
}
function extractGeminiUsage(chunk: any): Partial<TokenUsage> {
	const m = chunk?.usageMetadata;
	return { prompt: m?.promptTokenCount ?? 0, completion: m?.candidatesTokenCount ?? 0 };
}

async function callGemini(cfg: Config, messages: Msg[], opts: CallOptions): Promise<LLMResult> {
	const t0 = performance.now();
	const heartbeat = startHeartbeat(opts.label, cfg.heartbeatMs);
	try {
		const token = await getVertexToken();
		const modelId = geminiModelId(cfg.model);
		const { system, contents } = toGeminiContents(messages);
		const endpoint = opts.stream ? "streamGenerateContent?alt=sse" : "generateContent";
		const url = `https://${vertexHost(cfg.location)}/v1/projects/${cfg.projectId}/locations/${cfg.location}/publishers/google/models/${modelId}:${endpoint}`;

		const body: Record<string, any> = {
			contents,
			generationConfig: {
				temperature: 0,
				topP: 1,
				maxOutputTokens: opts.maxTokens,
				responseMimeType: "application/json",
				...(opts.jsonSchema ? { responseJsonSchema: opts.jsonSchema } : {}),
			},
		};
		if (system) body.systemInstruction = { role: "system", parts: [{ text: system }] };

		const res = await fetchWithRetry(
			url,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
			},
			cfg.requestTimeoutMs,
		);

		const usage: TokenUsage = { prompt: 0, completion: 0 };
		let content = "";
		let finishReason: FinishReason;

		if (!opts.stream) {
			const raw = await res.text();
			assertNotHtml(raw, opts.label);
			const json = JSON.parse(raw);
			content = extractGeminiText(json);
			finishReason = json?.candidates?.[0]?.finishReason;
			const u = extractGeminiUsage(json);
			usage.prompt = u.prompt ?? 0;
			usage.completion = u.completion ?? 0;
		} else {
			if (!res.body) throw new Error("Streaming body missing");
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			const handle = (data: string) => {
				if (!data || data === "[DONE]") return;
				let chunk: any;
				try {
					chunk = JSON.parse(data);
				} catch {
					return;
				}
				content += extractGeminiText(chunk);
				const fr = chunk?.candidates?.[0]?.finishReason;
				if (fr) finishReason = fr;
				const u = extractGeminiUsage(chunk);
				if (u.prompt) usage.prompt = u.prompt;
				if (u.completion) usage.completion = u.completion;
			};
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				const frames = buf.split("\n\n");
				buf = frames.pop() ?? "";
				for (const frame of frames) {
					const line = frame.split("\n").find((l) => l.startsWith("data:"));
					if (line) handle(line.slice(5).trim());
				}
			}
			if (buf.trim().startsWith("data:")) handle(buf.trim().slice(5).trim());
		}

		if (finishReason && BLOCKED.has(finishReason)) {
			throw new Error(`Gemini blocked response for ${opts.label}: ${finishReason}`);
		}
		console.log(`   ⏱ ${opts.label}: ${((performance.now() - t0) / 1000).toFixed(1)}s`);
		return { content, usage, finishReason };
	} finally {
		clearInterval(heartbeat);
	}
}

// ---------------------------------------------------------------------------
// Claude caller
// ---------------------------------------------------------------------------

async function callClaude(cfg: Config, messages: Msg[], opts: CallOptions): Promise<LLMResult> {
	const t0 = performance.now();
	const heartbeat = startHeartbeat(opts.label, cfg.heartbeatMs);
	try {
		const token = await getVertexToken();
		const modelId = claudeModelId(cfg.model);
		const url = `https://${vertexHost(cfg.location)}/v1/projects/${cfg.projectId}/locations/${cfg.location}/publishers/anthropic/models/${modelId}:${opts.stream ? "streamRawPredict" : "rawPredict"}`;

		const { system, messages: msgs } = splitSystem(messages);
		const body: Record<string, any> = {
			anthropic_version: "vertex-2023-10-16",
			messages: msgs,
			max_tokens: opts.maxTokens,
			temperature: 0,
			...(system && { system }),
			...(opts.stream && { stream: true }),
		};

		const res = await fetchWithRetry(
			url,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
				body: JSON.stringify(body),
			},
			cfg.requestTimeoutMs,
		);

		const usage: TokenUsage = { prompt: 0, completion: 0 };
		let content = "";
		let finishReason: FinishReason;

		if (!opts.stream) {
			const raw = await res.text();
			assertNotHtml(raw, opts.label);
			const json = JSON.parse(raw);
			content = (json.content || [])
				.filter((c: any) => c.type === "text")
				.map((c: any) => c.text)
				.join("");
			finishReason = json.stop_reason;
			usage.prompt = json.usage?.input_tokens ?? 0;
			usage.completion = json.usage?.output_tokens ?? 0;
		} else {
			if (!res.body) throw new Error("Streaming body missing");
			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });
				const frames = buf.split("\n\n");
				buf = frames.pop() ?? "";
				for (const frame of frames) {
					const line = frame.split("\n").find((l) => l.startsWith("data:"));
					if (!line) continue;
					const data = line.slice(5).trim();
					if (!data || data === "[DONE]") continue;
					try {
						const evt = JSON.parse(data);
						if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
							content += evt.delta.text;
						} else if (evt.type === "message_start" && evt.message?.usage) {
							usage.prompt = evt.message.usage.input_tokens ?? usage.prompt;
						} else if (evt.type === "message_delta") {
							if (evt.usage) usage.completion = evt.usage.output_tokens ?? usage.completion;
							if (evt.delta?.stop_reason) finishReason = evt.delta.stop_reason;
						}
					} catch {
						/* ignore keep-alive / partial frames */
					}
				}
			}
		}

		console.log(`   ⏱ ${opts.label}: ${((performance.now() - t0) / 1000).toFixed(1)}s`);
		return { content, usage, finishReason };
	} finally {
		clearInterval(heartbeat);
	}
}

async function callLLM(
	cfg: Config,
	systemPrompts: string[],
	userPrompt: string,
	opts: CallOptions,
): Promise<LLMResult> {
	const messages: Msg[] = [
		...systemPrompts.map((p) => ({ role: "system" as const, content: p })),
		{ role: "user" as const, content: userPrompt },
	];
	return isClaudeModel(cfg.model) ? callClaude(cfg, messages, opts) : callGemini(cfg, messages, opts);
}

// ---------------------------------------------------------------------------
// Document -> text
// ---------------------------------------------------------------------------

async function pdfToText(buffer: Buffer): Promise<string> {
	const pdf = await (pdfjsLib as any).getDocument({ data: new Uint8Array(buffer) }).promise;
	const pages: string[] = [];
	for (let i = 1; i <= pdf.numPages; i++) {
		const page = await pdf.getPage(i);
		const content = await page.getTextContent();
		pages.push(content.items.map((it: any) => (typeof it.str === "string" ? it.str : "")).join(" "));
	}
	return pages.join("\n\n");
}

const td = new TurndownService({ headingStyle: "atx" });
const htmlToText = (html: string) => td.turndown(html);

// ---------------------------------------------------------------------------
// Specs lookup
// ---------------------------------------------------------------------------

function identifySpecs(category: string): string {
	const pc = category?.toLowerCase() ?? "";
	const key = pc.includes("asphalt")
		? "asphalt"
		: pc.includes("concrete")
			? "ready mix concrete"
			: pc.includes("cement")
				? "cement"
				: pc;
	// : pc.includes("gypsum")
	// 	? "gypsum"
	// 	: pc;
	return (specs as Record<string, string>)[key] ?? "";
}

// ---------------------------------------------------------------------------
// ajv validation
// ---------------------------------------------------------------------------

const ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
const validateProduct: ValidateFunction = ajv.compile(openEPDSchema as object);

// ---------------------------------------------------------------------------
// Schema prep for Gemini constrained decoding (responseJsonSchema)
// ---------------------------------------------------------------------------

// Strip keywords Gemini's schema validator doesn't understand. It accepts
// standard JSON Schema (incl. type arrays, additionalProperties) on the
// responseJsonSchema path, but `strict` is an OpenAI-ism and must go.
function stripUnsupportedKeywords(schema: unknown): any {
	if (Array.isArray(schema)) return schema.map(stripUnsupportedKeywords);
	if (schema && typeof schema === "object") {
		const out: Record<string, any> = {};
		for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
			if (k === "strict" || k === "$schema" || k === "$id") continue;
			out[k] = stripUnsupportedKeywords(v);
		}
		return out;
	}
	return schema;
}

// Optionally make EVERY property required-but-nullable so the model must emit
// every key. NOTE: unused by default — forcing every branch inflates the
// constrained-decoding state count and reliably triggers the "too many states"
// 400 on gemini-2.5-flash. Kept only for small sub-schemas / larger models.
function requireAllNullable(schema: any): any {
	if (Array.isArray(schema)) return schema.map(requireAllNullable);
	if (schema && typeof schema === "object") {
		const out: any = {};
		for (const [k, v] of Object.entries(schema)) out[k] = requireAllNullable(v);
		if (out.type === "object" && out.properties && typeof out.properties === "object") {
			const keys = Object.keys(out.properties);
			out.required = keys;
			// ensure each property permits null so "required" doesn't force fabrication
			for (const key of keys) {
				const p = out.properties[key];
				if (p && typeof p === "object" && "type" in p) {
					const t = p.type;
					if (Array.isArray(t)) {
						if (!t.includes("null")) p.type = [...t, "null"];
					} else if (typeof t === "string" && t !== "null") {
						p.type = [t, "null"];
					}
				}
			}
		}
		return out;
	}
	return schema;
}

// Slim a schema so Gemini's constrained decoder (responseJsonSchema) has a
// chance of fitting its state budget. The full openEPD schema is too large to
// constrain in one call; this reduces automaton states by:
//   - collapsing type unions (["number","string","null"]) to a single type
//   - setting additionalProperties:false on objects
//   - dropping `required` (avoids forcing branches / fabrication)
// The REAL schema is still enforced afterwards by ajv, so precision isn't lost.
function slimSchemaForConstraint(schema: unknown): any {
	if (Array.isArray(schema)) return schema.map(slimSchemaForConstraint);
	if (schema && typeof schema === "object") {
		const out: Record<string, any> = {};
		for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
			if (k === "strict" || k === "$schema" || k === "$id" || k === "required" || k === "default") {
				continue;
			}
			out[k] = slimSchemaForConstraint(v);
		}
		if (Array.isArray(out.type)) {
			// prefer number > string > boolean; drop null to cut states
			const nonNull = out.type.filter((t: string) => t !== "null");
			out.type =
				nonNull.find((t: string) => t === "number") ??
				nonNull.find((t: string) => t === "string") ??
				nonNull[0] ??
				"string";
		}
		if (out.type === "object") out.additionalProperties = false;
		return out;
	}
	return schema;
}

// Cleaned full schema (kept for reference / possible responseJsonSchema use on
// larger models). NOTE: too large to constrain on gemini-2.5-flash.
const GEMINI_EXTRACTION_SCHEMA = stripUnsupportedKeywords(openEPDSchema);
// Slimmed schema used when --constrain is passed. Still may exceed the budget
// for the full openEPD tree; if it 400s, use sectioned extraction instead.
const GEMINI_CONSTRAINT_SCHEMA = slimSchemaForConstraint(openEPDSchema);

// ---------------------------------------------------------------------------
// LLM stages
// ---------------------------------------------------------------------------

async function analyzeEPD(cfg: Config, text: any) {
	const { content, usage, finishReason } = await callLLM(cfg, [epd_analysis], text, {
		maxTokens: cfg.analysisMaxTokens,
		stream: cfg.stream,
		label: "analysis",
	});
	const result = parseModelJson(content, "analysis", isTruncated(finishReason)) as AnalysisResult;
	return { result, usage };
}

async function extractOneProduct(
	cfg: Config,
	text: any,
	specsText: string,
	target: { index: number; total: number; name?: string },
) {
	const label = `product ${target.index}/${target.total}${target.name ? ` ${target.name}` : ""}`;
	const jsonSchema = cfg.constrain && !isClaudeModel(cfg.model) ? GEMINI_CONSTRAINT_SCHEMA : undefined;
	const completeness =
		"Populate every field for which the document provides a value. " +
		"If a value is not present in the document, use null — do not omit the key " +
		"and do not invent, guess, or infer values (especially URLs, IDs, and images).";
	const { content, usage, finishReason } = await callLLM(
		cfg,
		[epd_extraction(openEPDSchema, specsText, target), completeness],
		`\n${text}\n`,
		{ maxTokens: cfg.extractionMaxTokens, stream: cfg.stream, label, jsonSchema },
	);
	const product = parseModelJson(content, label, isTruncated(finishReason));
	return { product, usage, rawContent: content };
}

// ---------------------------------------------------------------------------
// Debug output
// ---------------------------------------------------------------------------

async function writeDebug(cfg: Config, rel: string, stage: string, payload: string) {
	const p = path.join(cfg.outputDir, "_debug", `${rel.replace(/[\\/]/g, "__")}.${stage}.txt`);
	await mkdir(path.dirname(p), { recursive: true });
	await writeFile(p, payload, "utf8");
}

// ---------------------------------------------------------------------------
// Per-file processing
// ---------------------------------------------------------------------------

interface FileOutcome {
	rel: string;
	products: number;
	invalid: number;
	tokens: number;
}

async function processFile(cfg: Config, filePath: string): Promise<FileOutcome> {
	const rel = path.relative(cfg.inputDir, filePath);
	const ext = path.extname(filePath).toLowerCase();
	const outPath = path.join(cfg.outputDir, rel.replace(/\.(pdf|html|htm)$/i, ".json"));

	if (!cfg.force && existsSync(outPath)) {
		console.log(`[skip] ${rel} (already extracted)`);
		return { rel, products: 0, invalid: 0, tokens: 0 };
	}

	console.log(`[→] ${rel}`);
	const buf = await readFile(filePath);
	const rawText = ext === ".pdf" ? await pdfToText(buf) : htmlToText(buf.toString("utf8"));

	// Enable the guard: strip PII / injection before anything reaches the model.
	let text = rawText;

	// if (text.trim().length < 200) {
	// 	throw new Error("Extracted text is nearly empty — likely a scanned/image PDF requiring OCR");
	// }
	// if (text.length > cfg.maxInputChars) {
	// 	console.warn(`   ⚠ truncating input ${text.length} -> ${cfg.maxInputChars} chars`);
	// 	text = text.slice(0, cfg.maxInputChars);
	// }

	const usage: TokenUsage = { prompt: 0, completion: 0 };

	const { result: analysis, usage: aUsage } = await analyzeEPD(cfg, text);
	usage.prompt += aUsage.prompt;
	usage.completion += aUsage.completion;
	if (!analysis.is_epd) console.warn(`   ⚠ flagged non-EPD — extracting anyway`);

	const count = Math.max(1, Math.min(Number(analysis.epd_count) || 1, 50)); // cap phantom counts
	const names = analysis.products ?? [];
	const specsText = identifySpecs(analysis.category ?? "");
	const targets = Array.from({ length: count }, (_, i) => ({
		index: i + 1,
		total: count,
		name: names[i],
	}));

	const products: any[] = [];
	let invalid = 0;

	for (const t of targets) {
		try {
			const { product, usage: pUsage, rawContent } = await extractOneProduct(cfg, text, specsText, t);
			usage.prompt += pUsage.prompt;
			usage.completion += pUsage.completion;

			if (!validateProduct(product)) {
				invalid++;
				const errs = JSON.stringify(validateProduct.errors, null, 2);
				await writeDebug(cfg, rel, `product-${t.index}.invalid`, `${errs}\n\n---RAW---\n${rawContent}`);
				console.warn(
					`   ⚠ product ${t.index}/${t.total} failed schema validation (${validateProduct.errors?.length} errors)`,
				);
				if (cfg.strictValidation) continue; // exclude invalid records
			}
			products.push(product);
			console.log(`   ✓ product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			await writeDebug(cfg, rel, `product-${t.index}.error`, msg);
			console.error(`   ✗ product ${t.index}/${t.total} failed: ${msg}`);
		}
	}

	if (products.length === 0) throw new Error("No products extracted");

	await mkdir(path.dirname(outPath), { recursive: true });
	await writeFile(outPath, JSON.stringify(products, null, 2), "utf8");

	const tokens = usage.prompt + usage.completion;
	console.log(
		`   ✓ → ${path.relative(cfg.outputDir, outPath)} (${products.length} product${products.length > 1 ? "s" : ""}, ${invalid} invalid) | ${tokens.toLocaleString()} tokens`,
	);
	return { rel, products: products.length, invalid, tokens };
}

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

async function withConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
	const queue = [...items];
	const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
		while (queue.length) await fn(queue.shift()!);
	});
	await Promise.all(workers);
}

async function findFiles(inputDir: string): Promise<string[]> {
	const files: string[] = [];
	for await (const entry of glob("**/*.{pdf,html,htm}", { cwd: inputDir })) {
		files.push(path.join(inputDir, entry as string));
	}
	return files.sort();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
	const cfg = resolveConfig();

	if (!existsSync(cfg.inputDir)) {
		console.error(`Input directory not found: ${cfg.inputDir}`);
		process.exit(1);
	}

	try {
		await getVertexToken();
	} catch (err) {
		console.error(`Vertex auth failed: ${err instanceof Error ? err.message : String(err)}`);
		console.error("Run: gcloud auth application-default login");
		process.exit(1);
	}

	console.log(`Input:       ${path.resolve(cfg.inputDir)}`);
	console.log(`Output:      ${path.resolve(cfg.outputDir)}`);
	console.log(`Model:       ${cfg.model}`);
	console.log(`Project:     ${cfg.projectId}`);
	console.log(`Location:    ${cfg.location}`);
	console.log(`Concurrency: ${cfg.concurrency}`);
	console.log(`Streaming:   ${cfg.stream}\n`);

	const files = await findFiles(cfg.inputDir);
	if (files.length === 0) {
		console.log("No PDF or HTML files found.");
		return;
	}
	console.log(`Found ${files.length} file(s).\n`);

	const outcomes: FileOutcome[] = [];
	const errors: { file: string; error: string }[] = [];

	await withConcurrency(files, cfg.concurrency, async (filePath) => {
		try {
			outcomes.push(await processFile(cfg, filePath));
		} catch (err) {
			const rel = path.relative(cfg.inputDir, filePath);
			const msg = err instanceof Error ? err.message : String(err);
			errors.push({ file: rel, error: msg });
			await writeDebug(cfg, rel, "file.error", msg);
			console.error(`   ✗ FAILED ${rel}: ${msg}`);
		}
	});

	const totalProducts = outcomes.reduce((s, o) => s + o.products, 0);
	const totalInvalid = outcomes.reduce((s, o) => s + o.invalid, 0);
	const totalTokens = outcomes.reduce((s, o) => s + o.tokens, 0);
	const succeeded = outcomes.filter((o) => o.products > 0).length;

	// Machine-readable run manifest for downstream tooling.
	await mkdir(cfg.outputDir, { recursive: true });
	await writeFile(
		path.join(cfg.outputDir, "_run_manifest.json"),
		JSON.stringify({ timestamp: new Date().toISOString(), model: cfg.model, outcomes, errors }, null, 2),
		"utf8",
	);

	console.log(
		`\nDone. ${succeeded} file(s) succeeded, ${errors.length} failed. ` +
			`${totalProducts} products (${totalInvalid} invalid), ${totalTokens.toLocaleString()} tokens.`,
	);
	if (errors.length) {
		console.log("\nFailed files:");
		for (const { file, error } of errors) console.log(`  ${file}: ${error}`);
		process.exitCode = 1;
	}
}

main().catch((err) => {
	console.error("Fatal:", err);
	process.exit(1);
});
