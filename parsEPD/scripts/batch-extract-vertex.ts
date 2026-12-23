// import { existsSync } from "node:fs";
// import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
// import path from "node:path";

// import { GoogleAuth } from "google-auth-library";
// import { jsonrepair } from "jsonrepair";
// import TurndownService from "turndown";
// // @ts-ignore — pdfjs legacy build has no bundler-compatible types
// import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

// import { guardDocumentForLLM } from "../frontend/src/lib/guards";
// import openEPDSchema from "../frontend/src/lib/openepd_validation_schema.json" with { type: "json" };
// import {
// 	epd_analysis_prompt as epd_analysis,
// 	extraction_prompt_json_single_gemini_2_5 as epd_extraction,
// } from "../frontend/src/lib/prompts";
// import specs from "../frontend/src/lib/specs";

// const INPUT_DIR = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds";
// const OUTPUT_DIR = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds_vertex";
// const MODEL = "google/gemini-2.5-flash"; // or "anthropic/claude-opus-4-6"
// const VERTEX_PROJECT_ID = "nist-gcp-el-parsepd";
// const VERTEX_LOCATION = "us-east5";
// const VERTEX_CLAUDE_LOCATION = VERTEX_LOCATION; // override if Claude is in different region
// const CONCURRENCY = 1;
// const HEARTBEAT_MS = 10000;

// // ---------- Vertex auth ----------
// const vertexAuth = new GoogleAuth({
// 	scopes: ["https://www.googleapis.com/auth/cloud-platform"],
// });

// async function getVertexToken(): Promise<string> {
// 	const t = await vertexAuth.getAccessToken();
// 	const token = typeof t === "string" ? t : (t as any)?.token;
// 	if (!token) throw new Error("Failed to obtain Vertex access token");
// 	return token;
// }

// function vertexHost(location: string): string {
// 	return location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
// }

// function isClaudeModel(model: string): boolean {
// 	return /^(anthropic\/)?claude/i.test(model);
// }

// // ---------- Claude request/response transforms ----------
// function splitSystem(messages: { role: string; content: string }[]): {
// 	system: string | undefined;
// 	messages: { role: string; content: string }[];
// } {
// 	const sys = messages
// 		.filter((m) => m.role === "system")
// 		.map((m) => m.content)
// 		.join("\n\n");
// 	const rest = messages.filter((m) => m.role !== "system");
// 	return { system: sys || undefined, messages: rest };
// }

// function anthropicToOpenAI(resp: any, requestedModel: string): any {
// 	const text = (resp.content || [])
// 		.filter((c: any) => c.type === "text")
// 		.map((c: any) => c.text)
// 		.join("");
// 	const stopMap: Record<string, string> = {
// 		end_turn: "stop",
// 		max_tokens: "length",
// 		stop_sequence: "stop",
// 		tool_use: "tool_calls",
// 	};
// 	return {
// 		id: resp.id,
// 		object: "chat.completion",
// 		model: resp.model || requestedModel,
// 		choices: [
// 			{
// 				index: 0,
// 				message: { role: "assistant", content: text },
// 				finish_reason: stopMap[resp.stop_reason] || "stop",
// 			},
// 		],
// 		usage: {
// 			prompt_tokens: resp.usage?.input_tokens ?? 0,
// 			completion_tokens: resp.usage?.output_tokens ?? 0,
// 		},
// 	};
// }

// // ---------- Types ----------
// interface TokenUsage {
// 	prompt: number;
// 	completion: number;
// }

// interface CallOptions {
// 	maxTokens?: number;
// 	stream?: boolean;
// 	label?: string;
// }

// // ---------- PDF/HTML helpers ----------
// function identifySpecs(product_category: string): string {
// 	const pc = product_category?.toLowerCase() ?? "";
// 	const key = pc.includes("asphalt")
// 		? "asphalt"
// 		: pc.includes("concrete")
// 			? "ready mix concrete"
// 			: pc.includes("cement")
// 				? "cement"
// 				: pc.includes("gypsum")
// 					? "gypsum"
// 					: pc;
// 	return (specs as Record<string, string>)[key] ?? "";
// }

// async function pdfToText(buffer: Buffer): Promise<string> {
// 	const data = new Uint8Array(buffer);
// 	const loadingTask = (pdfjsLib as any).getDocument({ data });
// 	const pdf = await loadingTask.promise;
// 	let text = "";
// 	for (let i = 1; i <= pdf.numPages; i++) {
// 		const page = await pdf.getPage(i);
// 		const content = await page.getTextContent();
// 		const strings = content.items.map((it: any) => (typeof it.str === "string" ? it.str : "")).join(" ");
// 		text += strings + "\n\n";
// 	}
// 	return text;
// }

// function htmlToText(html: string): string {
// 	const td = new TurndownService({ headingStyle: "atx" });
// 	return td.turndown(html);
// }

// function parseFirstObject(reply: string, label: string): any {
// 	const m = reply.match(/\{[\s\S]*\}/);
// 	if (!m) throw new Error(`No JSON object found for ${label}`);
// 	return JSON.parse(jsonrepair(m[0]));
// }

// function startHeartbeat(label: string) {
// 	const started = Date.now();
// 	return setInterval(() => {
// 		const sec = Math.round((Date.now() - started) / 1000);
// 		console.log(` … streaming ${label} (${sec}s)`);
// 	}, HEARTBEAT_MS);
// }

// async function fetchWithRetry(url: string, init: RequestInit, retries = 2) {
// 	let lastErr: unknown;
// 	const delays = [2000, 5000];

// 	for (let i = 0; i <= retries; i++) {
// 		try {
// 			const res = await fetch(url, init);
// 			if (res.ok) return res;
// 			const text = await res.text();
// 			if (![502, 503, 504].includes(res.status) || i === retries) {
// 				throw new Error(`Vertex error ${res.status}: ${text}`);
// 			}
// 			lastErr = new Error(`Transient upstream error ${res.status}: ${text}`);
// 		} catch (err) {
// 			lastErr = err;
// 			if (i === retries) throw lastErr;
// 		}
// 		await new Promise((r) => setTimeout(r, delays[i] ?? 10000));
// 	}

// 	throw lastErr;
// }

// // ---------- Core LLM call ----------
// async function callLLM(
// 	systemPrompts: string[],
// 	userPrompt: string,
// 	responseFormat?: { type: string; json_schema?: any },
// 	options?: CallOptions,
// ): Promise<{ content: string; usage: TokenUsage }> {
// 	const messages = [
// 		...systemPrompts.map((p) => ({ role: "system" as const, content: p })),
// 		{ role: "user" as const, content: userPrompt },
// 	];

// 	const label = options?.label ?? "llm call";
// 	const t0 = performance.now();
// 	const heartbeat = startHeartbeat(label);
// 	const maxTokens = options?.maxTokens ?? 5000;
// 	const useStream = options?.stream ?? true;

// 	try {
// 		const accessToken = await getVertexToken();
// 		const usage: TokenUsage = { prompt: 0, completion: 0 };

// 		if (isClaudeModel(MODEL)) {
// 			// Claude on Vertex: rawPredict endpoint, Anthropic request format
// 			const modelId = MODEL.replace(/^anthropic\//, "");
// 			const location = VERTEX_CLAUDE_LOCATION;
// 			const url = `https://${vertexHost(location)}/v1/projects/${VERTEX_PROJECT_ID}/locations/${location}/publishers/anthropic/models/${modelId}:rawPredict`;

// 			const { system, messages: msgs } = splitSystem(messages);
// 			const body: Record<string, any> = {
// 				anthropic_version: "vertex-2023-10-16",
// 				messages: msgs,
// 				max_tokens: maxTokens,
// 				temperature: 0,
// 				...(system && { system }),
// 			};

// 			if (useStream) {
// 				body.stream = true;
// 				const res = await fetchWithRetry(url, {
// 					method: "POST",
// 					headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
// 					body: JSON.stringify(body),
// 				});

// 				if (!res.body) throw new Error("Streaming response body missing");

// 				const reader = res.body.getReader();
// 				const decoder = new TextDecoder();
// 				let content = "";
// 				let buf = "";
// 				let streamedChars = 0;

// 				while (true) {
// 					const { done, value } = await reader.read();
// 					if (done) break;
// 					buf += decoder.decode(value, { stream: true });

// 					// Anthropic SSE uses double-newline block delimiters
// 					const parts = buf.split("\n\n");
// 					buf = parts.pop() ?? "";

// 					for (const block of parts) {
// 						const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
// 						if (!dataLine) continue;
// 						const data = dataLine.slice(5).trim();
// 						if (!data || data === "[DONE]") continue;

// 						try {
// 							const parsed = JSON.parse(data);
// 							if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
// 								const delta = parsed.delta.text;
// 								content += delta;
// 								streamedChars += delta.length;
// 								if (streamedChars >= 2000) {
// 									console.log(` … received ${content.length.toLocaleString()} chars for ${label}`);
// 									streamedChars = 0;
// 								}
// 							} else if (parsed.type === "message_delta" && parsed.usage) {
// 								usage.completion = parsed.usage.output_tokens ?? usage.completion;
// 							} else if (parsed.type === "message_start" && parsed.message?.usage) {
// 								usage.prompt = parsed.message.usage.input_tokens ?? usage.prompt;
// 							}
// 						} catch {}
// 					}
// 				}

// 				const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
// 				console.log(` ⏱ LLM ${label}: ${elapsed}s`);
// 				return { content, usage };
// 			} else {
// 				// Non-streaming Claude
// 				const res = await fetchWithRetry(url, {
// 					method: "POST",
// 					headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
// 					body: JSON.stringify(body),
// 				});
// 				const json = await res.json();
// 				const oai = anthropicToOpenAI(json, modelId);
// 				const content = oai.choices?.[0]?.message?.content ?? "";
// 				usage.prompt = oai.usage?.prompt_tokens ?? 0;
// 				usage.completion = oai.usage?.completion_tokens ?? 0;

// 				const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
// 				console.log(` ⏱ LLM ${label}: ${elapsed}s`);
// 				return { content, usage };
// 			}
// 		} else {
// 			// Gemini on Vertex: OpenAI-compatible endpoint
// 			const location = VERTEX_LOCATION;
// 			const url = `https://${vertexHost(location)}/v1/projects/${VERTEX_PROJECT_ID}/locations/${location}/endpoints/openapi/chat/completions`;
// 			const vertexModel = MODEL.includes("/") ? MODEL : `google/${MODEL}`;

// 			const bodyObj: Record<string, any> = {
// 				model: vertexModel,
// 				messages,
// 				temperature: 0,
// 				max_tokens: maxTokens,
// 				top_p: 1,
// 				stream: useStream,
// 				response_format: {
// 					type: "text",
// 					mime_type: "application/json",
// 					schema: openEPDSchema,
// 				},
// 			};

// 			const res = await fetchWithRetry(url, {
// 				method: "POST",
// 				headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
// 				body: JSON.stringify(bodyObj),
// 			});

// 			if (!res.body) throw new Error("Streaming response body missing");

// 			if (!useStream) {
// 				const json = await res.json();
// 				const content = json.choices?.[0]?.message?.content ?? "";
// 				if (json.usage) {
// 					usage.prompt = json.usage.prompt_tokens ?? 0;
// 					usage.completion = json.usage.completion_tokens ?? 0;
// 				}
// 				const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
// 				console.log(` ⏱ LLM ${label}: ${elapsed}s`);
// 				return { content, usage };
// 			}

// 			// Gemini streaming — same OpenAI SSE format as RChat
// 			const reader = res.body.getReader();
// 			const decoder = new TextDecoder();
// 			let content = "";
// 			let buf = "";
// 			let streamedChars = 0;

// 			while (true) {
// 				const { done, value } = await reader.read();
// 				if (done) break;

// 				buf += decoder.decode(value, { stream: true });
// 				const lines = buf.split("\n");
// 				buf = lines.pop() ?? "";

// 				for (const line of lines) {
// 					const trimmed = line.trim();
// 					if (!trimmed.startsWith("data:")) continue;

// 					const data = trimmed.slice(5).trim();
// 					if (!data || data === "[DONE]") continue;

// 					try {
// 						const parsed = JSON.parse(data);
// 						const delta = parsed.choices?.[0]?.delta?.content;
// 						if (delta) {
// 							content += delta;
// 							streamedChars += delta.length;
// 							if (streamedChars >= 2000) {
// 								console.log(` … received ${content.length.toLocaleString()} chars for ${label}`);
// 								streamedChars = 0;
// 							}
// 						}
// 						if (parsed.usage) {
// 							usage.prompt = parsed.usage.prompt_tokens ?? usage.prompt;
// 							usage.completion = parsed.usage.completion_tokens ?? usage.completion;
// 						}
// 					} catch {}
// 				}
// 			}

// 			if (buf.trim().startsWith("data:")) {
// 				const data = buf.trim().slice(5).trim();
// 				if (data && data !== "[DONE]") {
// 					try {
// 						const parsed = JSON.parse(data);
// 						const delta = parsed.choices?.[0]?.delta?.content;
// 						if (delta) content += delta;
// 						if (parsed.usage) {
// 							usage.prompt = parsed.usage.prompt_tokens ?? usage.prompt;
// 							usage.completion = parsed.usage.completion_tokens ?? usage.completion;
// 						}
// 					} catch {}
// 				}
// 			}

// 			const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
// 			console.log(` ⏱ LLM ${label}: ${elapsed}s`);
// 			return { content, usage };
// 		}
// 	} finally {
// 		clearInterval(heartbeat);
// 	}
// }

// // ---------- Pipeline steps ----------
// interface AnalysisResult {
// 	is_epd: boolean;
// 	category: string | null;
// 	epd_count: number;
// 	products: string[];
// }

// async function analyzeEPD(text: string): Promise<{ result: AnalysisResult; usage: TokenUsage }> {
// 	const { content, usage } = await callLLM(
// 		[epd_analysis],
// 		text,
// 		{ type: "json_object" },
// 		{ maxTokens: 1000, stream: true, label: "analysis" },
// 	);
// 	return { result: parseFirstObject(content, "EPD analysis"), usage };
// }

// async function extractOneProduct(
// 	text: string,
// 	specsText: string,
// 	target: { index: number; total: number; name?: string },
// ): Promise<{ product: any; usage: TokenUsage }> {
// 	const label = target.name
// 		? `product ${target.index}/${target.total} ${target.name}`
// 		: `product ${target.index}/${target.total}`;
// 	const { content, usage } = await callLLM(
// 		[epd_extraction(openEPDSchema, specsText, target)],
// 		`\n${text}\n`,
// 		{ type: "json_object" },
// 		{ maxTokens: 5000, stream: true, label },
// 	);
// 	return { product: parseFirstObject(content, target.name ?? `product ${target.index}`), usage };
// }

// // ---------- Concurrency + file helpers ----------
// async function withConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
// 	const queue = [...items];
// 	const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
// 		while (queue.length > 0) {
// 			const item = queue.shift()!;
// 			await fn(item);
// 		}
// 	});
// 	await Promise.all(workers);
// }

// async function findFiles(inputDir: string): Promise<string[]> {
// 	const files: string[] = [];
// 	for await (const entry of glob("**/*.{pdf,html,htm}", { cwd: inputDir, withFileTypes: false })) {
// 		files.push(path.join(inputDir, entry as string));
// 	}
// 	return files.sort();
// }

// async function processFile(filePath: string, inputDir: string, outputDir: string): Promise<void> {
// 	const rel = path.relative(inputDir, filePath);
// 	const ext = path.extname(filePath).toLowerCase();
// 	const outPath = path.join(outputDir, rel.replace(/\.(pdf|html|htm)$/i, ".json"));

// 	console.log(`[→] ${rel}`);

// 	const buf = await readFile(filePath);
// 	const rawText = ext === ".pdf" ? await pdfToText(buf) : htmlToText(buf.toString("utf8"));

// 	const safeText = rawText;
// 	void guardDocumentForLLM;

// 	const { result: analysis, usage: analysisUsage } = await analyzeEPD(safeText);
// 	if (!analysis.is_epd) {
// 		console.warn(` ⚠ LLM flagged ${rel} as non-EPD — extracting anyway`);
// 	}

// 	const totalUsage: TokenUsage = { prompt: analysisUsage.prompt, completion: analysisUsage.completion };
// 	const category = analysis.category ?? "";
// 	const count = Math.max(1, Number(analysis.epd_count) || 1);
// 	const names: string[] = analysis.products ?? [];
// 	const specsData = identifySpecs(category);

// 	const targets = Array.from({ length: count }, (_, i) => ({
// 		index: i + 1,
// 		total: count,
// 		name: names[i],
// 	}));

// 	const results: any[] = [];
// 	for (const t of targets) {
// 		try {
// 			console.log(` ↳ Extracting product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
// 			const r = await extractOneProduct(safeText, specsData, t);
// 			results.push(r.product);
// 			totalUsage.prompt += r.usage.prompt;
// 			totalUsage.completion += r.usage.completion;
// 			console.log(` ✓ Done product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
// 		} catch (err) {
// 			const msg = err instanceof Error ? err.message : String(err);
// 			console.error(` ✗ Product ${t.index}/${t.total} extraction failed${t.name ? ` (${t.name})` : ""}: ${msg}`);
// 		}
// 	}

// 	if (results.length === 0) throw new Error("No products extracted");

// 	await mkdir(path.dirname(outPath), { recursive: true });
// 	await writeFile(outPath, JSON.stringify(results, null, 2), "utf8");

// 	const totalTokens = totalUsage.prompt + totalUsage.completion;
// 	console.log(
// 		` ✓ → ${path.relative(outputDir, outPath)} (${results.length} product${results.length > 1 ? "s" : ""}) | tokens: ${totalTokens.toLocaleString()} (↑${totalUsage.prompt.toLocaleString()} prompt, ↓${totalUsage.completion.toLocaleString()} completion)`,
// 	);
// }

// // ---------- Main ----------
// async function main() {
// 	const inputDir = INPUT_DIR;
// 	const outputDir = OUTPUT_DIR;

// 	if (!existsSync(inputDir)) {
// 		console.error(`Input directory not found: ${inputDir}`);
// 		process.exit(1);
// 	}

// 	if (!VERTEX_PROJECT_ID) {
// 		console.error("VERTEX_PROJECT_ID not set");
// 		process.exit(1);
// 	}

// 	if (!VERTEX_LOCATION) {
// 		console.error("VERTEX_LOCATION not set");
// 		process.exit(1);
// 	}

// 	// Validate ADC is available before processing any files
// 	try {
// 		await getVertexToken();
// 	} catch (err) {
// 		const msg = err instanceof Error ? err.message : String(err);
// 		console.error(`Vertex auth failed: ${msg}`);
// 		console.error("Run: gcloud auth application-default login");
// 		process.exit(1);
// 	}

// 	const concurrency = Math.max(1, CONCURRENCY);

// 	console.log(`Input:       ${path.resolve(inputDir)}`);
// 	console.log(`Output:      ${path.resolve(outputDir)}`);
// 	console.log(`Model:       ${MODEL}`);
// 	console.log(`Project:     ${VERTEX_PROJECT_ID}`);
// 	console.log(`Location:    ${VERTEX_LOCATION}`);
// 	console.log(`Concurrency: ${concurrency}`);
// 	console.log(`Streaming heartbeat: ${HEARTBEAT_MS}ms`);
// 	console.log("");

// 	const files = await findFiles(inputDir);
// 	if (files.length === 0) {
// 		console.log("No PDF or HTML files found.");
// 		process.exit(0);
// 	}

// 	console.log(`Found ${files.length} file(s).\n`);

// 	let succeeded = 0;
// 	let failed = 0;
// 	const errors: { file: string; error: string }[] = [];

// 	await withConcurrency(files, concurrency, async (filePath) => {
// 		try {
// 			await processFile(filePath, inputDir, outputDir);
// 			succeeded++;
// 		} catch (err) {
// 			failed++;
// 			const rel = path.relative(inputDir, filePath);
// 			const msg = err instanceof Error ? err.message : String(err);
// 			errors.push({ file: rel, error: msg });
// 			console.error(` ✗ FAILED ${rel}: ${msg}`);
// 		}
// 	});

// 	console.log(`\nDone. ${succeeded} succeeded, ${failed} failed.`);
// 	if (errors.length > 0) {
// 		console.log("\nFailed files:");
// 		for (const { file, error } of errors) {
// 			console.log(` ${file}: ${error}`);
// 		}
// 	}
// }

// main().catch((err) => {
// 	console.error("Fatal:", err);
// 	process.exit(1);
// });

import { existsSync } from "node:fs";
import { glob, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { GoogleAuth } from "google-auth-library";
import { jsonrepair } from "jsonrepair";
import TurndownService from "turndown";
// @ts-ignore
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

import { guardDocumentForLLM } from "../frontend/src/lib/guards";
import openEPDSchema from "../frontend/src/lib/openepd_validation_schema.json" with { type: "json" };
import {
	epd_analysis_prompt as epd_analysis,
	extraction_prompt_json_single_gemini_2_5 as epd_extraction,
} from "../frontend/src/lib/prompts";
import specs from "../frontend/src/lib/specs";

const INPUT_DIR = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds";
const OUTPUT_DIR = "C:/Users/pnd6/OneDrive - NIST/Desktop/parsepd-evals/epds_vertex";
const MODEL = "google/gemini-2.5-flash";
const VERTEX_PROJECT_ID = "nist-gcp-el-parsepd";
const VERTEX_LOCATION = "us-east5";
const VERTEX_CLAUDE_LOCATION = VERTEX_LOCATION;
const CONCURRENCY = 1;
const HEARTBEAT_MS = 10000;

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
// Vertex Helpers
// ---------------------------------------------------------------------------

function vertexHost(location: string): string {
	return location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
}

const isClaudeModel = (model: string): boolean => /^(anthropic\/)?claude/i.test(model);
const geminiModelId = (model: string): string => model.replace(/^google\//, "");

function splitSystem(messages: Msg[]) {
	const system =
		messages
			.filter((m) => m.role === "system")
			.map((m) => m.content)
			.join("\n\n") || undefined;
	return { system, messages: messages.filter((m) => m.role !== "system") };
}

function anthropicToOpenAI(resp: any, requestedModel: string): any {
	const text = (resp.content || [])
		.filter((c: any) => c.type === "text")
		.map((c: any) => c.text)
		.join("");
	const stopMap: Record<string, string> = {
		end_turn: "stop",
		max_tokens: "length",
		stop_sequence: "stop",
		tool_use: "tool_calls",
	};
	return {
		id: resp.id,
		object: "chat.completion",
		model: resp.model || requestedModel,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: text },
				finish_reason: stopMap[resp.stop_reason] || "stop",
			},
		],
		usage: {
			prompt_tokens: resp.usage?.input_tokens ?? 0,
			completion_tokens: resp.usage?.output_tokens ?? 0,
		},
	};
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
// Types
// ---------------------------------------------------------------------------

type Msg = { role: "system" | "user" | "assistant"; content: string };
type FinishReason = string | undefined;

interface TokenUsage {
	prompt: number;
	completion: number;
}

interface CallOptions {
	maxTokens: number;
	stream: boolean;
	label: string;
}

interface LLMResult {
	content: string;
	usage: TokenUsage;
	finishReason: FinishReason;
}

// interface StructuredOutputConfig {
// 	schema?: object;
// 	mimeType?: string;
// }

interface AnalysisResult {
	is_epd: boolean;
	category: string | null;
	epd_count: number;
	products: string[];
}

const analysisSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		is_epd: { type: "boolean" },
		category: { anyOf: [{ type: "string" }, { type: "null" }] },
		epd_count: { type: "integer" },
		products: {
			type: "array",
			items: { type: "string" },
		},
	},
	required: ["is_epd", "category", "epd_count", "products"],
};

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

async function readResponseTextSafe(res: any): Promise<string> {
	const text = await res.text();
	if (text.trim().startsWith("<!doctype") || text.trim().startsWith("<html")) {
		throw new Error(`Received HTML instead of JSON from Vertex: ${text.slice(0, 300)}`);
	}
	return text;
}

function startHeartbeat(label: string) {
	const started = Date.now();
	return setInterval(() => {
		const sec = Math.round((Date.now() - started) / 1000);
		console.log(` … streaming ${label} (${sec}s)`);
	}, HEARTBEAT_MS);
}

// ---------------------------------------------------------------------------
// JSON parsing (repair only NON-truncated output)
// ---------------------------------------------------------------------------

function parseJsonStrict(reply: string, label: string, truncated: boolean): any {
	const trimmed = reply.trim();
	if (!trimmed) throw new Error(`Empty response for ${label}`);
	if (truncated) {
		throw new Error(`Output truncated for ${label} — raise max tokens or split the document`);
	}

	try {
		return JSON.parse(trimmed);
	} catch {
		try {
			return JSON.parse(jsonrepair(trimmed));
		} catch (err) {
			throw new Error(
				`Failed to parse JSON for ${label}: ${
					err instanceof Error ? err.message : String(err)
				}\nRaw prefix: ${trimmed.slice(0, 800)}`,
			);
		}
	}
}

const isTruncated = (fr: FinishReason) => fr === "MAX_TOKENS" || fr === "max_tokens" || fr === "length";

// Finish reasons that indicate the model refused / was filtered.
const BLOCKED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT"]);

// ---------------------------------------------------------------------------
// Gemini caller (mimeType-only structured output)
// ---------------------------------------------------------------------------

function extractGeminiTextFromChunk(chunk: any): string {
	const parts = chunk?.candidates?.[0]?.content?.parts;
	if (!Array.isArray(parts)) return "";
	return parts.map((p: any) => p?.text ?? "").join("");
}

function extractGeminiUsage(chunk: any): Partial<TokenUsage> {
	const meta = chunk?.usageMetadata;
	return {
		prompt: meta?.promptTokenCount ?? meta?.inputTokenCount ?? 0,
		completion: meta?.candidatesTokenCount ?? meta?.outputTokenCount ?? 0,
	};
}

// async function callGeminiNative(
// 	messages: { role: string; content: string }[],
// 	structured: StructuredOutputConfig | undefined,
// 	options?: CallOptions,
// ): Promise<{ content: string; usage: TokenUsage }> {
// 	const label = options?.label ?? "gemini call";
// 	const maxTokens = options?.maxTokens ?? 5000;
// 	const useStream = options?.stream ?? true;
// 	const t0 = performance.now();
// 	const heartbeat = startHeartbeat(label);

// 	try {
// 		const accessToken = await getVertexToken();
// 		const modelId = geminiModelId(MODEL);
// 		const { system, contents } = toGeminiContents(messages);
// 		const endpoint = useStream ? "streamGenerateContent" : "generateContent";
// 		const url = `https://${vertexHost(VERTEX_LOCATION)}/v1/projects/${VERTEX_PROJECT_ID}/locations/${VERTEX_LOCATION}/publishers/google/models/${modelId}:${endpoint}`;

// 		const body: Record<string, any> = {
// 			contents,
// 			generationConfig: {
// 				temperature: 0,
// 				topP: 1,
// 				maxOutputTokens: maxTokens,
// 				...(structured?.mimeType ? { responseMimeType: structured.mimeType } : {}),
// 				...(structured?.schema ? { responseSchema: structured.schema } : {}),
// 			},
// 		};

// 		if (system) {
// 			body.systemInstruction = {
// 				role: "system",
// 				parts: [{ text: system }],
// 			};
// 		}

// 		const usage: TokenUsage = { prompt: 0, completion: 0 };

// 		const res = await fetchWithRetry(url, {
// 			method: "POST",
// 			headers: {
// 				"Content-Type": "application/json",
// 				Authorization: `Bearer ${accessToken}`,
// 			},
// 			body: JSON.stringify(body),
// 		});

// 		if (!useStream) {
// 			const raw = await readResponseTextSafe(res);
// 			const json = JSON.parse(raw);
// 			const content = extractGeminiTextFromChunk(json);
// 			const u = extractGeminiUsage(json);
// 			usage.prompt = u.prompt ?? 0;
// 			usage.completion = u.completion ?? 0;

// 			const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
// 			console.log(` ⏱ LLM ${label}: ${elapsed}s`);
// 			return { content, usage };
// 		}

// 		if (!res.body) throw new Error("Streaming response body missing");

// 		const reader = res.body.getReader();
// 		const decoder = new TextDecoder();
// 		let raw = "";
// 		let content = "";
// 		let streamedChars = 0;

// 		while (true) {
// 			const { done, value } = await reader.read();
// 			if (done) break;
// 			raw += decoder.decode(value, { stream: true });
// 		}
// 		raw += decoder.decode();

// 		const trimmed = raw.trim();
// 		if (trimmed.startsWith("<!doctype") || trimmed.startsWith("<html")) {
// 			throw new Error(`Received HTML instead of stream JSON from Vertex: ${trimmed.slice(0, 300)}`);
// 		}

// 		const lines = trimmed
// 			.split("\n")
// 			.map((l) => l.trim())
// 			.filter(Boolean);

// 		for (const line of lines) {
// 			let parsed: any;
// 			try {
// 				parsed = JSON.parse(line);
// 			} catch {
// 				continue;
// 			}

// 			const delta = extractGeminiTextFromChunk(parsed);
// 			if (delta) {
// 				content += delta;
// 				streamedChars += delta.length;
// 				if (streamedChars >= 2000) {
// 					console.log(` … received ${content.length.toLocaleString()} chars for ${label}`);
// 					streamedChars = 0;
// 				}
// 			}

// 			const u = extractGeminiUsage(parsed);
// 			if (u.prompt) usage.prompt = u.prompt;
// 			if (u.completion) usage.completion = u.completion;
// 		}

// 		const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
// 		console.log(` ⏱ LLM ${label}: ${elapsed}s`);
// 		return { content, usage };
// 	} finally {
// 		clearInterval(heartbeat);
// 	}
// }

async function callGemini(messages: Msg[], opts: CallOptions): Promise<LLMResult> {
	const t0 = performance.now();
	const heartbeat = startHeartbeat(opts.label);
	try {
		const token = await getVertexToken();
		const modelId = geminiModelId(MODEL);
		const { system, contents } = toGeminiContents(messages);
		const endpoint = opts.stream ? "streamGenerateContent?alt=sse" : "generateContent";
		const url = `https://${vertexHost(VERTEX_LOCATION)}/v1/projects/${VERTEX_PROJECT_ID}/locations/${VERTEX_LOCATION}/publishers/google/models/${modelId}:${endpoint}`;

		const body: Record<string, any> = {
			contents,
			generationConfig: {
				temperature: 0,
				topP: 1,
				maxOutputTokens: opts.maxTokens,
				responseMimeType: "application/json",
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
			HEARTBEAT_MS,
		);

		const usage: TokenUsage = { prompt: 0, completion: 0 };
		let content = "";
		let finishReason: FinishReason;

		if (!opts.stream) {
			const raw = await res.text();
			readResponseTextSafe(raw);
			const json = JSON.parse(raw);
			content = extractGeminiTextFromChunk(json);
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
				content += extractGeminiTextFromChunk(chunk);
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

async function callClaudeVertex(
	messages: { role: string; content: string }[],
	options?: CallOptions,
): Promise<{ content: string; usage: TokenUsage }> {
	const label = options?.label ?? "claude call";
	const t0 = performance.now();
	const heartbeat = startHeartbeat(label);
	const maxTokens = options?.maxTokens ?? 5000;
	const useStream = options?.stream ?? true;

	try {
		const accessToken = await getVertexToken();
		const usage: TokenUsage = { prompt: 0, completion: 0 };

		const modelId = MODEL.replace(/^anthropic\//, "");
		const location = VERTEX_CLAUDE_LOCATION;
		const url = `https://${vertexHost(location)}/v1/projects/${VERTEX_PROJECT_ID}/locations/${location}/publishers/anthropic/models/${modelId}:rawPredict`;

		const { system, messages: msgs } = splitSystem(messages);
		const body: Record<string, any> = {
			anthropic_version: "vertex-2023-10-16",
			messages: msgs,
			max_tokens: maxTokens,
			temperature: 0,
			...(system && { system }),
		};

		if (useStream) {
			body.stream = true;
			const res = await fetchWithRetry(url, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
				body: JSON.stringify(body),
			});

			if (!res.body) throw new Error("Streaming response body missing");

			const reader = res.body.getReader();
			const decoder = new TextDecoder();
			let content = "";
			let buf = "";
			let streamedChars = 0;

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += decoder.decode(value, { stream: true });

				const parts = buf.split("\n\n");
				buf = parts.pop() ?? "";

				for (const block of parts) {
					const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
					if (!dataLine) continue;
					const data = dataLine.slice(5).trim();
					if (!data || data === "[DONE]") continue;

					try {
						const parsed = JSON.parse(data);
						if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
							const delta = parsed.delta.text;
							content += delta;
							streamedChars += delta.length;
							if (streamedChars >= 2000) {
								console.log(` … received ${content.length.toLocaleString()} chars for ${label}`);
								streamedChars = 0;
							}
						} else if (parsed.type === "message_delta" && parsed.usage) {
							usage.completion = parsed.usage.output_tokens ?? usage.completion;
						} else if (parsed.type === "message_start" && parsed.message?.usage) {
							usage.prompt = parsed.message.usage.input_tokens ?? usage.prompt;
						}
					} catch {}
				}
			}

			const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
			console.log(` ⏱ LLM ${label}: ${elapsed}s`);
			return { content, usage };
		} else {
			const res = await fetchWithRetry(url, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
				body: JSON.stringify(body),
			});
			const json = await res.json();
			const oai = anthropicToOpenAI(json, modelId);
			const content = oai.choices?.[0]?.message?.content ?? "";
			usage.prompt = oai.usage?.prompt_tokens ?? 0;
			usage.completion = oai.usage?.completion_tokens ?? 0;

			const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
			console.log(` ⏱ LLM ${label}: ${elapsed}s`);
			return { content, usage };
		}
	} finally {
		clearInterval(heartbeat);
	}
}

async function callLLM(
	systemPrompts: string[],
	userPrompt: string,
	// structured?: StructuredOutputConfig,
	options: CallOptions,
): Promise<LLMResult> {
	const messages = [
		...systemPrompts.map((p) => ({ role: "system" as const, content: p })),
		{ role: "user" as const, content: userPrompt },
	];

	// if (isClaudeModel(MODEL)) {
	// 	return callClaudeVertex(messages, options);
	// }

	return callGemini(messages, options);
}

// ---------------------------------------------------------------------------
// Document -> text
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Specs lookup
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// LLM Stages
// ---------------------------------------------------------------------------

async function analyzeEPD(text: string) {
	const { content, usage, finishReason } = await callLLM([epd_analysis], text, {
		maxTokens: 1000,
		stream: true,
		label: "analysis",
	});

	return { result: parseJsonStrict(content, "EPD analysis", isTruncated(finishReason)), usage };
}

async function extractOneProduct(
	text: string,
	specsText: string,
	target: { index: number; total: number; name?: string },
) {
	const label = target.name
		? `product ${target.index}/${target.total} ${target.name}`
		: `product ${target.index}/${target.total}`;

	const { content, usage, finishReason } = await callLLM(
		[epd_extraction(openEPDSchema, specsText, target)],
		`\n${text}\n`,
		{ maxTokens: 7000, stream: true, label },
	);

	return {
		product: parseJsonStrict(content, target.name ?? `product ${target.index}`, isTruncated(finishReason)),
		usage,
		rawContent: content,
	};
}

async function writeDebugFailure(outputDir: string, rel: string, stage: string, payload: string) {
	const debugPath = path.join(outputDir, "_debug", rel.replace(/[\\/]/g, "__") + `.${stage}.txt`);
	await mkdir(path.dirname(debugPath), { recursive: true });
	await writeFile(debugPath, payload, "utf8");
}

// ---------------------------------------------------------------------------
// Per-file processing
// ---------------------------------------------------------------------------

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

async function processFile(filePath: string, inputDir: string, outputDir: string): Promise<void> {
	const rel = path.relative(inputDir, filePath);
	const ext = path.extname(filePath).toLowerCase();
	const outPath = path.join(outputDir, rel.replace(/\.(pdf|html|htm)$/i, ".json"));

	console.log(`[→] ${rel}`);

	const buf = await readFile(filePath);
	const rawText = ext === ".pdf" ? await pdfToText(buf) : htmlToText(buf.toString("utf8"));

	const safeText = rawText;
	void guardDocumentForLLM;

	const { result: analysis, usage: analysisUsage } = await analyzeEPD(safeText);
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
			const r = await extractOneProduct(safeText, specsData, t);
			results.push(r.product);
			totalUsage.prompt += r.usage.prompt;
			totalUsage.completion += r.usage.completion;
			console.log(` ✓ Done product ${t.index}/${t.total}${t.name ? `: ${t.name}` : ""}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			await writeDebugFailure(outputDir, rel, `product-${t.index}`, msg);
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

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
	const inputDir = INPUT_DIR;
	const outputDir = OUTPUT_DIR;

	if (!existsSync(inputDir)) {
		console.error(`Input directory not found: ${inputDir}`);
		process.exit(1);
	}

	if (!VERTEX_PROJECT_ID) {
		console.error("VERTEX_PROJECT_ID not set");
		process.exit(1);
	}

	if (!VERTEX_LOCATION) {
		console.error("VERTEX_LOCATION not set");
		process.exit(1);
	}

	try {
		await getVertexToken();
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`Vertex auth failed: ${msg}`);
		console.error("Run: gcloud auth application-default login");
		process.exit(1);
	}

	const concurrency = Math.max(1, CONCURRENCY);

	console.log(`Input:       ${path.resolve(inputDir)}`);
	console.log(`Output:      ${path.resolve(outputDir)}`);
	console.log(`Model:       ${MODEL}`);
	console.log(`Project:     ${VERTEX_PROJECT_ID}`);
	console.log(`Location:    ${VERTEX_LOCATION}`);
	console.log(`Concurrency: ${concurrency}`);
	console.log(`Streaming heartbeat: ${HEARTBEAT_MS}ms`);
	console.log("");

	const files = await findFiles(inputDir);
	if (files.length === 0) {
		console.log("No PDF or HTML files found.");
	}

	console.log(`Found ${files.length} file(s).\n`);

	let succeeded = 0;
	let failed = 0;
	const errors: { file: string; error: string }[] = [];

	await withConcurrency(files, concurrency, async (filePath) => {
		try {
			await processFile(filePath, inputDir, outputDir);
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
