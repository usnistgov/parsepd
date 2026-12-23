import { existsSync, readFileSync } from "node:fs";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { jsonrepair } from "jsonrepair";
import TurndownService from "turndown";
// @ts-ignore — pdfjs legacy build has no bundler-compatible types
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

import { guardDocumentForLLM } from "../frontend/src/lib/guards";
import openEPDSchema from "../frontend/src/lib/openepd_validation_schema.json" with { type: "json" };
import { epd_analysis_prompt_nemotron, extraction_prompt_json_single_nemotron } from "../frontend/src/lib/prompts";
import specs from "../frontend/src/lib/specs";

// Load backend env vars (VITE_LLM_URL, VITE_RCHAT_API_KEY) without dotenv dependency
const backendEnvPath = path.resolve(import.meta.dirname, "../../backend/.env");
const backendEnv: Record<string, string> = {};
if (existsSync(backendEnvPath)) {
	for (const line of readFileSync(backendEnvPath, "utf8").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		backendEnv[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
	}
}

const INPUT_DIR = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds";
const MODEL = "USAI_gpt-5.4-latest-guardrails-defaultv2";
// "USAI_gemini-2.5-pro";
const OUTPUT_DIR = `C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds_usai/${MODEL}`;
// "NVIDIA-Nemotron-3-Super-120B-A12B-FP8";
const API_URL = "https://trill.nist.gov/v1";
// (process.env.VITE_LLM_URL ?? backendEnv["VITE_LLM_URL"] ?? "").replace(/\/+$/, "");
const API_KEY = "sk-V5b3kbSbSn1ANoYsNfIKzg";
// process.env.VITE_RCHAT_API_KEY ?? backendEnv["VITE_RCHAT_API_KEY"] ?? "";
const CONCURRENCY = 1;

function identifySpecs(product_category: string): string {
	const pc = product_category?.toLowerCase() ?? "";
	const key = pc.includes("asphalt")
		? "asphalt"
		: pc.includes("concrete")
			? "ready mix concrete"
			: pc.includes("cement")
				? "cement"
				: pc.includes("gypsum")
					? "gypsum"
					: pc;
	return (specs as Record<string, string>)[key] ?? "";
}

// ---- types ----------------------------------------------------------------

interface LLMParams {
	apiUrl: string;
	apiKey: string;
	model: string;
}

interface AnalysisResult {
	is_epd: boolean;
	category: string | null;
	epd_count: number;
	products: string[];
}

interface TokenUsage {
	prompt: number;
	completion: number;
}

// ---- helpers ---------------------------------------------------------------

async function pdfToText(buffer: Buffer): Promise<string> {
	const data = new Uint8Array(buffer);
	const loadingTask = (pdfjsLib as any).getDocument({ data });
	const pdf = await loadingTask.promise;
	let text = "";
	for (let i = 1; i <= pdf.numPages; i++) {
		const page = await pdf.getPage(i);
		const content = await page.getTextContent();
		const strings = content.items.map((it: any) => (typeof it.str === "string" ? it.str : "")).join(" ");
		text += strings + "\n\n";
	}
	return text;
}

function htmlToText(html: string): string {
	const td = new TurndownService({ headingStyle: "atx" });
	return td.turndown(html);
}

function parseFirstObject(reply: string, label: string): any {
	const m = reply.match(/\{[\s\S]*\}/);
	if (!m) throw new Error(`No JSON object found for ${label}`);
	return JSON.parse(jsonrepair(m[0]));
}

async function callLLM(
	params: LLMParams,
	systemPrompts: string[],
	userPrompt: string,
	responseFormat?: { type: string; json_schema?: any },
	options?: { maxTokens?: number; stream?: boolean },
): Promise<{ content: string; usage: TokenUsage }> {
	const messages = [
		...systemPrompts.map((p) => ({ role: "system" as const, content: p })),
		{ role: "user" as const, content: userPrompt },
	];

	const t0 = performance.now();
	const reqLabel = `model=${params.model} url=${params.apiUrl}/chat/completions`;
	const res = await fetchWithRetry(`${params.apiUrl}/chat/completions`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${params.apiKey}`,
		},
		body: JSON.stringify({
			model: params.model,
			messages,
			temperature: 0,
			max_tokens: options?.maxTokens ?? 3500,
			top_p: 1,
			stream: options?.stream ?? true,
			// stream_options: { include_usage: true },
			...(responseFormat && { response_format: responseFormat }),
		}),
	});

	// fetchWithRetry only ever resolves with res.ok — a non-2xx response would have thrown.
	// Parse the body defensively: a 200 with a truncated or non-JSON payload is still a failure.

	if (!(options?.stream ?? false)) {
		let parsed: any;
		try {
			parsed = await res.json();
		} catch (err) {
			const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
			console.log(`  ⏱ LLM: ${elapsed}s (bad JSON body)`);
			throw new Error(`LLM returned unparseable JSON body: ${err instanceof Error ? err.message : String(err)}`);
		}

		// Surface API-level errors that arrive with a 200 status (some gateways do this).
		if (parsed?.error) {
			const detail = typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error);
			throw new Error(detail);
		}

		const choice = parsed.choices?.[0];
		const content = choice?.message?.content ?? "";
		if (!content) {
			const reason = choice?.finish_reason ?? "unknown";
			throw new Error(`LLM returned empty content (finish_reason: ${reason})`);
		}
		if (choice?.finish_reason === "length") {
			console.warn(`  ⚠ LLM response truncated (hit max_tokens=${options?.maxTokens ?? 3500})`);
		}

		const usage: TokenUsage = {
			prompt: parsed.usage?.prompt_tokens ?? 0,
			completion: parsed.usage?.completion_tokens ?? 0,
		};

		const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
		console.log(` ⏱ LLM: ${elapsed}s`);
		return { content, usage };
	}

	if (!res.body) {
		throw new Error("LLM streaming response had no body");
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let content = "";
	let buf = "";
	let finishReason: string | null = null;
	const usage: TokenUsage = { prompt: 0, completion: 0 };

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop()!;
			for (const line of lines) {
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (data === "[DONE]") continue;
				let parsed: any;
				try {
					parsed = JSON.parse(data);
				} catch {
					// Ignore keep-alive comments / partial frames; a genuinely broken stream
					// surfaces later as empty content.
					continue;
				}
				if (parsed?.error) {
					const detail = typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error);
					throw new Error(detail);
				}
				const choice = parsed.choices?.[0];
				const delta = choice?.delta?.content;
				if (delta) content += delta;
				if (choice?.finish_reason) finishReason = choice.finish_reason;
				if (parsed.usage) {
					usage.prompt = parsed.usage.prompt_tokens ?? usage.prompt;
					usage.completion = parsed.usage.completion_tokens ?? usage.completion;
				}
			}
		}
	} catch (err) {
		const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
		console.log(`  ⏱ LLM: ${elapsed}s (stream error)`);
		throw new Error(`LLM stream interrupted: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		reader.releaseLock?.();
	}

	if (!content) {
		throw new Error(`LLM stream produced no content (finish_reason: ${finishReason ?? "none"})`);
	}
	if (finishReason === "length") {
		console.warn(`  ⚠ LLM response truncated (hit max_tokens=${options?.maxTokens ?? 3500})`);
	}

	const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
	console.log(`  ⏱ LLM: ${elapsed}s`);
	return { content, usage };
}

async function analyzeEPD(params: LLMParams, text: string): Promise<{ result: AnalysisResult; usage: TokenUsage }> {
	const { content, usage } = await callLLM(
		params,
		[epd_analysis_prompt_nemotron],
		text,
		{ type: "json_object" },
		{ maxTokens: 1000, stream: false },
	);
	return { result: parseFirstObject(content, "EPD analysis"), usage };
}

async function extractOneProduct(
	params: LLMParams,
	text: string,
	specs: string,
	target: { index: number; total: number; name?: string },
): Promise<{ product: any; usage: TokenUsage }> {
	const { content, usage } = await callLLM(
		params,
		[extraction_prompt_json_single_nemotron(openEPDSchema, specs, target)],
		`<epd_content>\n${text}\n</epd_content>`,
		{ type: "json_schema", json_schema: { name: "openepd", strict: false, schema: openEPDSchema } },
		{ maxTokens: 3500, stream: false },
	);
	return { product: parseFirstObject(content, target.name ?? `product ${target.index}`), usage };
}

// ---- concurrency limiter ---------------------------------------------------

async function withConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
	const queue = [...items];
	const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
		while (queue.length > 0) {
			const item = queue.shift()!;
			await fn(item);
		}
	});
	await Promise.all(workers);
}

const REQUEST_TIMEOUT_MS = 300000; // 5 min — abort a hung connection instead of stalling the batch forever

// HTTP statuses worth retrying: transient upstream/proxy failures + rate limiting.
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

async function fetchWithRetry(url: string, init: RequestInit, retries = 2): Promise<Response> {
	let lastErr: Error = new Error("fetchWithRetry: no attempt made");
	const delays = [2000, 5000];

	for (let i = 0; i <= retries; i++) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

		let res: Response;
		try {
			res = await fetch(url, { ...init, signal: controller.signal });
		} catch (err) {
			// Network-level failure: DNS, connection reset, or our own timeout abort.
			const aborted = err instanceof Error && err.name === "AbortError";
			lastErr = aborted
				? new Error(`Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s (${url})`)
				: new Error(`Network error contacting ${url}: ${err instanceof Error ? err.message : String(err)}`);

			// Timeouts and connection errors are usually transient — retry unless we're out of attempts.
			if (i === retries) throw lastErr;
			await new Promise((r) => setTimeout(r, delays[i] ?? 10000));
			continue;
		} finally {
			clearTimeout(timer);
		}

		if (res.ok) return res;

		// Read the error body once so it survives past retry decisions.
		let text = "";
		try {
			text = await res.text();
		} catch {
			text = "<unreadable response body>";
		}

		if (!RETRYABLE_STATUS.has(res.status) || i === retries) {
			throw new Error(`API error ${res.status} ${res.statusText} from ${url}: ${text.slice(0, 500)}`);
		}

		lastErr = new Error(`Transient API error ${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
		const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
		await new Promise((r) => setTimeout(r, retryAfter ?? delays[i] ?? 10000));
	}

	throw lastErr;
}

// Honor a server-provided Retry-After (seconds, or HTTP-date) so we back off exactly as asked.
function parseRetryAfter(header: string | null): number | undefined {
	if (!header) return undefined;
	const secs = Number(header);
	if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
	const when = Date.parse(header);
	if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
	return undefined;
}

// ---- file discovery --------------------------------------------------------

async function findFiles(inputDir: string): Promise<string[]> {
	const files: string[] = [];
	for await (const entry of glob("**/*.{pdf,html,htm}", {
		cwd: inputDir,
		withFileTypes: false,
	})) {
		files.push(path.join(inputDir, entry as string));
	}
	return files.sort();
}

// ---- per-file pipeline -----------------------------------------------------

async function processFile(filePath: string, inputDir: string, outputDir: string, params: LLMParams): Promise<void> {
	const rel = path.relative(inputDir, filePath);
	const ext = path.extname(filePath).toLowerCase();
	const outPath = path.join(outputDir, rel.replace(/\.(pdf|html|htm)$/i, ".json"));

	console.log(`[→] ${rel}`);

	// 1. read + convert
	const buf = await readFile(filePath);
	let rawText: string;
	if (ext === ".pdf") {
		rawText = await pdfToText(buf);
	} else {
		rawText = htmlToText(buf.toString("utf8"));
	}

	// 2. sanitize
	// const { safeText, report } = guardDocumentForLLM(rawText);
	// if (report.is_suspicious) {
	// 	console.warn(`  ⚠ Prompt injection detected in ${rel} — content redacted`);
	// }

	const safeText = rawText;

	// 3. identify category + product count (always run, but don't abort on is_epd: false)
	const { result: analysis, usage: analysisUsage } = await analyzeEPD(params, safeText);
	if (!analysis.is_epd) {
		console.warn(`  ⚠ LLM flagged ${rel} as non-EPD — extracting anyway`);
	}

	const totalUsage: TokenUsage = { prompt: analysisUsage.prompt, completion: analysisUsage.completion };

	const category = analysis.category ?? "";
	const count = Math.max(1, Number(analysis.epd_count) || 1);
	const names: string[] = analysis.products ?? [];

	// console.log(`  category="${category}" products=${count}`);

	// 4. get category-specific specs
	const specsData = identifySpecs(category);

	// 5. extract JSON for each product in parallel
	// const targets = Array.from({ length: count }, (_, i) => ({
	// 	index: i + 1,
	// 	total: count,
	// 	name: names[i],
	// }));

	// const settled = await Promise.allSettled(targets.map((t) => extractOneProduct(params, safeText, specsData, t)));

	// const results: any[] = [];
	// settled.forEach((r, i) => {
	// 	if (r.status === "fulfilled") {
	// 		results.push(r.value.product);
	// 		totalUsage.prompt += r.value.usage.prompt;
	// 		totalUsage.completion += r.value.usage.completion;
	// 	} else {
	// 		console.error(`✗ Product ${i + 1} extraction failed:`, (r.reason as Error).message);
	// 	}
	// });

	const targets = Array.from({ length: count }, (_, i) => ({
		index: i + 1,
		total: count,
		name: names[i],
	}));

	const results: any[] = [];

	for (const t of targets) {
		try {
			console.log(`  ↳ Extracting product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);

			const r = await extractOneProduct(params, safeText, specsData, t);

			results.push(r.product);
			totalUsage.prompt += r.usage.prompt;
			totalUsage.completion += r.usage.completion;

			console.log(`    ✓ Done product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`    ✗ Product ${t.index}/${t.total} extraction failed${t.name ? ` (${t.name})` : ""}: ${msg}`);
		}
	}

	if (results.length === 0) {
		throw new Error("No products extracted");
	}

	// 6. write output (mirror folder structure)
	await mkdir(path.dirname(outPath), { recursive: true });
	await writeFile(outPath, JSON.stringify(results, null, 2), "utf8");

	const totalTokens = totalUsage.prompt + totalUsage.completion;
	console.log(
		`  ✓ → ${path.relative(outputDir, outPath)} (${results.length} product${results.length > 1 ? "s" : ""}) | tokens: ${totalTokens.toLocaleString()} (↑${totalUsage.prompt.toLocaleString()} prompt, ↓${totalUsage.completion.toLocaleString()} completion)`,
	);
}

// ---- main ------------------------------------------------------------------

async function main() {
	// const { values } = parseArgs({
	// 	options: {
	// 		input: { type: "string", short: "i" },
	// 		output: { type: "string", short: "o" },
	// 		model: { type: "string", short: "m", default: "Llama-4-Maverick-17B-128E-Instruct-FP8" },
	// 		backend: { type: "string", short: "b", default: process.env.VITE_LLM_BACKEND ?? "rchat" },
	// 		"api-url": { type: "string", default: process.env.VITE_API_URL ?? "http://localhost:5000" },
	// 		concurrency: { type: "string", short: "c", default: "4" },
	// 	},
	// 	strict: true,
	// });

	const inputDir = INPUT_DIR;
	const outputDir = OUTPUT_DIR;

	if (!existsSync(inputDir)) {
		console.error(`Input directory not found: ${inputDir}`);
		process.exit(1);
	}

	if (!API_URL) {
		console.error("VITE_LLM_URL not set — check backend/.env");
		process.exit(1);
	}
	if (!API_KEY) {
		console.error("VITE_RCHAT_API_KEY not set — check backend/.env");
		process.exit(1);
	}

	const params: LLMParams = {
		apiUrl: API_URL,
		apiKey: API_KEY,
		model: MODEL,
	};
	const concurrency = Math.max(1, CONCURRENCY);

	console.log(`Input:       ${path.resolve(inputDir)}`);
	console.log(`Output:      ${path.resolve(outputDir)}`);
	console.log(`Model:       ${params.model}`);
	console.log(`API URL:     ${params.apiUrl}`);
	console.log(`Concurrency: ${concurrency}`);
	console.log("");

	const files = await findFiles(inputDir);
	if (files.length === 0) {
		console.log("No PDF or HTML files found.");
		process.exit(0);
	}
	console.log(`Found ${files.length} file(s).\n`);

	let succeeded = 0;
	let failed = 0;
	const errors: { file: string; error: string }[] = [];

	await withConcurrency(files, concurrency, async (filePath) => {
		try {
			await processFile(filePath, inputDir, outputDir, params);
			succeeded++;
		} catch (err) {
			failed++;
			const rel = path.relative(inputDir, filePath);
			const msg = err instanceof Error ? err.message : String(err);
			errors.push({ file: rel, error: msg });
			console.error(`  ✗ FAILED ${rel}: ${msg}`);
		}
	});

	console.log(`\nDone. ${succeeded} succeeded, ${failed} failed.`);
	if (errors.length > 0) {
		console.log("\nFailed files:");
		for (const { file, error } of errors) {
			console.log(`  ${file}: ${error}`);
		}
	}
}

main().catch((err) => {
	console.error("Fatal:", err);
	process.exit(1);
});
