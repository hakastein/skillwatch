import { useEffect, useState } from "react";
import { useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";

export type { Calibration, Event, Feed, FileDiff, Memory, Rules, Skill, SkillDetail, Tree, Version } from "../src/api-types";

export const PANEL = "skillwatch";

export function useApi() {
  return useRpc<typeof rpcContract>();
}

export function useData<T>(load: (api: ReturnType<typeof useApi>) => Promise<T>, key: string) {
  const api = useApi();
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useRealtime("changed", () => setTick((t) => t + 1));
  useEffect(() => {
    setData(null);
    setErr(null);
  }, [key]);
  useEffect(() => {
    let live = true;
    load(api).then(
      (value) => live && setData(value),
      (e: unknown) => live && setErr(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [key, tick]);
  return { data, err };
}

export function useGo() {
  const nav = useBbNavigate();
  return {
    href: (subPath: string) => `/plugins/${PANEL}/${PANEL}/${subPath}`,
    to: (subPath: string) => nav.toPluginPanel(PANEL, { subPath }),
    thread: (id: string) => nav.toThread(id),
    compose: (prompt: string) => nav.toCompose({ initialPrompt: prompt, focusPrompt: true }),
  };
}

export function parseRoute(subPath: string | undefined) {
  const [k = "feed", ...rest] = (subPath ?? "").split("/").filter(Boolean);
  return { k, arg: decodeURIComponent(rest.join("/")) };
}
