import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bbCli } from "./bbcli.ts";
import type { EventRow } from "./db.ts";
import { runAgent } from "./reviewer.ts";
import type { Skillwatch } from "./service.ts";

const DAY_MS = 24 * 3600 * 1000;
const PROMPT_CHARS = 2000;

export interface CuratorConfig {
  projectId: string;
  providerId: string;
  model: string;
  reasoningLevel: string;
  timeoutSec: number;
}

const PROMPT = `Ты куратор знаний агентов bb. Раз в сутки ты сам чистишь и пополняешь память и скилы; пользователь ничего не читает и не отвечает, он только смотрит ленту skillwatch.

Данные за период {period} в \`{data}\`:
- \`memories\` — записи памяти, созданные, изменённые и забытые агентами за период; у изменённых есть прошлая версия;
- \`threads\` — треды с репликами пользователя за период: id, проект, заголовок, реплики;
{backlog}
Правила, по которым ревьюер skillwatch пропускает записи, лежат в \`{rules}\`. Прочитай их первыми: ты пишешь по ним.

1. **Записанное.** Каждую запись из \`memories\` проверь: эпизод, выданный за правило; вода, хеджирование или no-op вместо факта; дубль записи, скила или \`AGENTS.md\`; место в репозитории, \`AGENTS.md\` или скиле; устарело или противоречит записи, скилу, \`AGENTS.md\`. Нормальную не трогай. Плохую исправь сам: \`bb memory update|forget\` с \`--reason\`, слияние, перенос в скил.
2. **Поправки.** В \`threads\` найди реплики, где пользователь указал агенту на ошибку или сказал, как надо. Контекст смотри через \`bb thread log <id>\`. Пропусти урок, если он уже есть в памяти, скиле или \`AGENTS.md\`, или он разовый. Остальное запиши сам: запись памяти по скилу memory или правку своего скила в \`~/.bb/skills\`.
3. **Репозитории.** Уроки, которым место в \`AGENTS.md\` репозитория, в \`~/.bb/skill-sources/agent-tools\` или в коде, сам не правь: для каждого выполни \`bb skillwatch note --title "<репозиторий или скил: суть>" --body-file -\` и передай в stdin файл и готовый текст правки.

Каждую запись памяти и правку скила проверяет ревьюер skillwatch: команда ждёт вердикта до нескольких минут. Запускай команды по одной на переднем плане и дожидайся результата каждой; фоновые команды запрещены, ход заканчивай, только когда по всем записям есть ответ. Отказ приходит ошибкой команды: исправь запись так, как сказано в заметке, или откажись от неё; не повторяй её без изменений. Пользователь не решает за тебя: где два варианта, выбери по более позднему решению пользователя. Для записи другого проекта ставь перед командой \`BB_PROJECT_ID=<projectId>\`.

Последним сообщением дай итог в 3–8 строк: что изменено, что ушло заметками, что пропущено и почему.`;

const BACKLOG = `- \`backlog\` — треды прежних отчётов о памяти (id). В каждом нумерованные пункты: часть исполнена по ответам пользователя, часть нет. Прочитай их через \`bb thread log <id> --all\`, сверь каждый пункт с текущим состоянием памяти, скилов и репозиториев и доведи до конца живые пункты по правилам ниже. Противоречия между отчётами решай по более позднему. Отчёты не трогай: их архивирует пользователь.
`;

function promptText(input: unknown): string {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return "";
  return input
    .map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text" ? String((part as { text?: string }).text ?? "") : ""))
    .join("\n");
}

async function userPrompts(since: number, skip: Set<string>) {
  const byThread = new Map<string, { at: number; text: string }[]>();
  let cursor: string | null = null;
  for (;;) {
    const page = JSON.parse(
      await bbCli(["prompt-history", "list", "--limit", "200", "--json", ...(cursor ? ["--cursor", cursor] : [])]),
    ) as { entries: { createdAt: number; threadId?: string; input: unknown }[]; nextCursor: string | null };
    for (const entry of page.entries) {
      if (entry.createdAt < since) return byThread;
      if (!entry.threadId || skip.has(entry.threadId)) continue;
      const text = promptText(entry.input).trim();
      if (!text) continue;
      const list = byThread.get(entry.threadId) ?? [];
      list.push({ at: entry.createdAt, text: text.slice(0, PROMPT_CHARS) });
      byThread.set(entry.threadId, list);
    }
    cursor = page.nextCursor;
    if (!cursor) return byThread;
  }
}

export async function runCurator(
  sw: Skillwatch,
  config: CuratorConfig,
  options: { backlog?: string[]; rulesPath: string; signal?: AbortSignal },
): Promise<string> {
  const { bb, db } = sw;
  const now = Date.now();
  const since = (await bb.storage.kv.get<number>("curatorLastRun")) ?? now - DAY_MS;
  await sw.pollMemory();
  const memories = (
    db
      .prepare(
        `SELECT * FROM events WHERE kind = 'memory' AND ts >= ? AND actor IN ('agent', 'curator') ORDER BY id`,
      )
      .all(since) as EventRow[]
  ).map((event) => ({
    id: event.target,
    action: event.action,
    threadId: event.thread_id,
    now: JSON.parse(event.after ?? "{}").snapshot,
    previous: event.before ? JSON.parse(event.before) : null,
    review: event.status,
  }));
  const own = new Set(
    (db.prepare(`SELECT thread_id FROM agent_threads`).all() as { thread_id: string }[]).map((r) => r.thread_id),
  );
  const prompts = await userPrompts(since, own);
  const threads = [];
  for (const [threadId, list] of prompts) {
    let thread: { title?: string | null; projectId?: string } = {};
    try {
      thread = (await bb.sdk.threads.get({ threadId })) as typeof thread;
    } catch {
      thread = {};
    }
    threads.push({
      id: threadId,
      projectId: thread.projectId ?? null,
      title: thread.title ?? null,
      prompts: list.sort((a, b) => a.at - b.at),
    });
  }
  const backlog = options.backlog ?? [];
  if (memories.length === 0 && threads.length === 0 && backlog.length === 0) {
    await bb.storage.kv.set("curatorLastRun", now);
    return "nothing to curate";
  }
  const dir = path.join(bb.server.experimental_dataDir, "plugins", bb.pluginId, "curator");
  mkdirSync(dir, { recursive: true });
  const dataPath = path.join(dir, `${new Date(now).toISOString().slice(0, 10)}.json`);
  writeFileSync(dataPath, JSON.stringify({ period: { from: since, to: now }, memories, threads, backlog }, null, 1));
  const stamp = (ms: number) => new Date(ms).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
  const prompt = PROMPT.replace("{period}", `${stamp(since)} – ${stamp(now)}`)
    .replace("{data}", dataPath)
    .replace("{rules}", options.rulesPath)
    .replace("{backlog}", backlog.length > 0 ? BACKLOG : "");
  const { output, threadId } = await runAgent(bb, db, {
    role: "curator",
    projectId: config.projectId,
    title: `skillwatch curator ${new Date(now).toISOString().slice(0, 10)}`,
    prompt,
    providerId: config.providerId,
    model: config.model,
    reasoningLevel: config.reasoningLevel,
    timeoutSec: config.timeoutSec,
    signal: options.signal,
  });
  await bb.storage.kv.set("curatorLastRun", now);
  await sw.note(threadId, "Куратор: итог", output.trim() || "(пустой ответ)");
  return output;
}
