import { existsSync, readFileSync } from "node:fs";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { jsonrepair } from "jsonrepair";
import TurndownService from "turndown";
// @ts-ignore — pdfjs legacy build has no bundler-compatible types
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

import { guardDocumentForLLM } from "../frontend/src/lib/guards";
import openEPDSchema from "../frontend/src/lib/openepd_validation_schema.json" with { type: "json" };
import {
	epd_analysis_prompt_nemotron as epd_analysis,
	extraction_prompt_json_single_nemotron as epd_extraction,
} from "../frontend/src/lib/prompts";
import specs from "../frontend/src/lib/specs";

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
// "C:/Users/pnd6/OneDrive - NIST/Desktop/EPDs/eval_test_asphalt";
const OUTPUT_DIR = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds_rchat";
// "C:/Users/pnd6/OneDrive - NIST/Desktop/EPDs/parsEPD/eval_test_asphalt";
const MODEL = "NVIDIA-Nemotron-3-Super-120B-A12B-FP8";
const API_URL = "https://rchat.nist.gov/api";
const API_KEY = "sk-88c9e175ed5b426ba52374c278f50418";
const CONCURRENCY = 1;
const HEARTBEAT_MS = 10000;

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

interface CallOptions {
	maxTokens?: number;
	stream?: boolean;
	label?: string;
}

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

function startHeartbeat(label: string) {
	const started = Date.now();
	return setInterval(() => {
		const sec = Math.round((Date.now() - started) / 1000);
		console.log(` … streaming ${label} (${sec}s)`);
	}, HEARTBEAT_MS);
}

async function fetchWithRetry(url: string, init: RequestInit, retries = 2) {
	let lastErr: unknown;
	const delays = [2000, 5000];

	for (let i = 0; i <= retries; i++) {
		try {
			const res = await fetch(url, init);
			if (res.ok) return res;
			const text = await res.text();
			if (![502, 503, 504].includes(res.status) || i === retries) {
				throw new Error(`RChat error ${res.status}: ${text}`);
			}
			lastErr = new Error(`Transient upstream error ${res.status}: ${text}`);
		} catch (err) {
			lastErr = err;
			if (i === retries) throw lastErr;
		}
		await new Promise((r) => setTimeout(r, delays[i] ?? 10000));
	}

	throw lastErr;
}

async function callLLM(
	params: LLMParams,
	systemPrompts: string[],
	userPrompt: string,
	responseFormat?: { type: string; json_schema?: any },
	options?: CallOptions,
): Promise<{ content: string; usage: TokenUsage }> {
	const messages = [
		...systemPrompts.map((p) => ({ role: "system" as const, content: p })),
		{ role: "user" as const, content: userPrompt },
	];

	const label = options?.label ?? "llm call";
	const t0 = performance.now();
	const heartbeat = startHeartbeat(label);

	try {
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
				max_tokens: options?.maxTokens ?? 5000,
				top_p: 1,
				stream: options?.stream ?? true,
				stream_options: { include_usage: true },
				...(responseFormat && { response_format: responseFormat }),
			}),
		});

		if (!res.body) {
			throw new Error("Streaming response body missing");
		}

		const usage: TokenUsage = { prompt: 0, completion: 0 };

		if (options?.stream === false) {
			const json = await res.json();
			const content = json.choices?.[0]?.message?.content ?? "";
			if (json.usage) {
				usage.prompt = json.usage.prompt_tokens ?? 0;
				usage.completion = json.usage.completion_tokens ?? 0;
			}
			return { content, usage };
		}

		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let content = "";
		let buf = "";
		let streamedChars = 0;

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			buf += decoder.decode(value, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";

			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed.startsWith("data:")) continue;

				const data = trimmed.slice(5).trim();
				if (!data || data === "[DONE]") continue;

				try {
					const parsed = JSON.parse(data);
					const delta = parsed.choices?.[0]?.delta?.content;
					if (delta) {
						content += delta;
						streamedChars += delta.length;
						if (streamedChars >= 2000) {
							console.log(` … received ${content.length.toLocaleString()} chars for ${label}`);
							streamedChars = 0;
						}
					}
					if (parsed.usage) {
						usage.prompt = parsed.usage.prompt_tokens ?? usage.prompt;
						usage.completion = parsed.usage.completion_tokens ?? usage.completion;
					}
				} catch {}
			}
		}

		if (buf.trim().startsWith("data:")) {
			const data = buf.trim().slice(5).trim();
			if (data && data !== "[DONE]") {
				try {
					const parsed = JSON.parse(data);
					const delta = parsed.choices?.[0]?.delta?.content;
					if (delta) content += delta;
					if (parsed.usage) {
						usage.prompt = parsed.usage.prompt_tokens ?? usage.prompt;
						usage.completion = parsed.usage.completion_tokens ?? usage.completion;
					}
				} catch {}
			}
		}

		const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
		console.log(` ⏱ LLM ${label}: ${elapsed}s`);
		return { content, usage };
	} finally {
		clearInterval(heartbeat);
	}
}

async function analyzeEPD(params: LLMParams, text: string): Promise<{ result: AnalysisResult; usage: TokenUsage }> {
	const { content, usage } = await callLLM(
		params,
		[epd_analysis],
		text,
		{ type: "json_object" },
		{ maxTokens: 1000, stream: true, label: "analysis" },
	);
	return { result: parseFirstObject(content, "EPD analysis"), usage };
}

async function extractOneProduct(
	params: LLMParams,
	text: string,
	specsText: string,
	target: { index: number; total: number; name?: string },
): Promise<{ product: any; usage: TokenUsage }> {
	const label = target.name
		? `product ${target.index}/${target.total} ${target.name}`
		: `product ${target.index}/${target.total}`;
	const { content, usage } = await callLLM(
		params,
		[epd_extraction(openEPDSchema, specsText, target)],
		`\n${text}\n`,
		{ type: "json_schema", json_schema: { name: "openepd", strict: false, schema: openEPDSchema } },
		{ maxTokens: 5000, stream: true, label },
	);
	return { product: parseFirstObject(content, target.name ?? `product ${target.index}`), usage };
}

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

async function findFiles(inputDir: string): Promise<string[]> {
	const files: string[] = [];
	for await (const entry of glob("**/*.{pdf,html,htm}", { cwd: inputDir, withFileTypes: false })) {
		files.push(path.join(inputDir, entry as string));
	}
	return files.sort();
}

async function processFile(filePath: string, inputDir: string, outputDir: string, params: LLMParams): Promise<void> {
	const rel = path.relative(inputDir, filePath);
	const ext = path.extname(filePath).toLowerCase();
	const outPath = path.join(outputDir, rel.replace(/\.(pdf|html|htm)$/i, ".json"));

	console.log(`[→] ${rel}`);

	const buf = await readFile(filePath);
	const rawText = ext === ".pdf" ? await pdfToText(buf) : htmlToText(buf.toString("utf8"));

	const safeText = rawText;
	void guardDocumentForLLM;

	const { result: analysis, usage: analysisUsage } = await analyzeEPD(params, safeText);
	if (!analysis.is_epd) {
		console.warn(` ⚠ LLM flagged ${rel} as non-EPD — extracting anyway`);
	}

	const totalUsage: TokenUsage = { prompt: analysisUsage.prompt, completion: analysisUsage.completion };
	const category = analysis.category ?? "";
	const count = Math.max(1, Number(analysis.epd_count) || 1);
	const names: string[] = analysis.products ?? [];
	const specsData = identifySpecs(category);

	const targets = Array.from({ length: count }, (_, i) => ({
		index: i + 1,
		total: count,
		name: names[i],
	}));

	const results: any[] = [];
	for (const t of targets) {
		try {
			console.log(` ↳ Extracting product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
			const r = await extractOneProduct(params, safeText, specsData, t);
			results.push(r.product);
			totalUsage.prompt += r.usage.prompt;
			totalUsage.completion += r.usage.completion;
			console.log(` ✓ Done product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(` ✗ Product ${t.index}/${t.total} extraction failed${t.name ? ` (${t.name})` : ""}: ${msg}`);
		}
	}

	if (results.length === 0) throw new Error("No products extracted");

	await mkdir(path.dirname(outPath), { recursive: true });
	await writeFile(outPath, JSON.stringify(results, null, 2), "utf8");

	const totalTokens = totalUsage.prompt + totalUsage.completion;
	console.log(
		` ✓ → ${path.relative(outputDir, outPath)} (${results.length} product${results.length > 1 ? "s" : ""}) | tokens: ${totalTokens.toLocaleString()} (↑${totalUsage.prompt.toLocaleString()} prompt, ↓${totalUsage.completion.toLocaleString()} completion)`,
	);
}

async function main() {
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

	const params: LLMParams = { apiUrl: API_URL, apiKey: API_KEY, model: MODEL };
	const concurrency = Math.max(1, CONCURRENCY);

	console.log(`Input: ${path.resolve(inputDir)}`);
	console.log(`Output: ${path.resolve(outputDir)}`);
	console.log(`Model: ${params.model}`);
	console.log(`API URL: ${params.apiUrl}`);
	console.log(`Concurrency: ${concurrency}`);
	console.log(`Streaming heartbeat: ${HEARTBEAT_MS}ms`);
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
			console.error(` ✗ FAILED ${rel}: ${msg}`);
		}
	});

	console.log(`\nDone. ${succeeded} succeeded, ${failed} failed.`);
	if (errors.length > 0) {
		console.log("\nFailed files:");
		for (const { file, error } of errors) {
			console.log(` ${file}: ${error}`);
		}
	}
}

main().catch((err) => {
	console.error("Fatal:", err);
	process.exit(1);
});
