import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { Button } from "@/components/ui/button";
import { useNav } from "./ui/common";
import { CalibrationPage, FeedPage, HistoryPage, ItemPage, LibraryPage, RulesPage } from "./ui/pages";

const TABS = [
  { id: "", label: "Feed" },
  { id: "library", label: "Library" },
  { id: "rules", label: "Rules" },
  { id: "calibration", label: "Calibration" },
];

function Skillwatch({ subPath }: PluginNavPanelProps) {
  const nav = useNav();
  const [head = "", ...rest] = subPath.split("/").filter(Boolean).map(decodeURIComponent);
  const arg = rest.join("/");
  const tab = head === "item" || head === "skill" || head === "memory" ? (head === "item" ? "" : "library") : head;

  let page;
  if (head === "item" && arg) page = <ItemPage itemKey={arg} />;
  else if (head === "skill" && arg) page = <HistoryPage kind="skill" target={arg} />;
  else if (head === "memory" && arg) page = <HistoryPage kind="memory" target={arg} />;
  else if (head === "library") page = <LibraryPage />;
  else if (head === "rules") page = <RulesPage />;
  else if (head === "calibration") page = <CalibrationPage />;
  else page = <FeedPage />;

  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-4xl space-y-4">
        <nav className="flex items-center gap-1 border-b border-border pb-2">
          {TABS.map((t) => (
            <Button key={t.id} size="sm" variant={tab === t.id ? "secondary" : "ghost"} className="h-7" onClick={() => nav.to(t.id)}>
              {t.label}
            </Button>
          ))}
          {(head === "item" || head === "skill" || head === "memory") && (
            <Button size="sm" variant="ghost" className="ml-auto h-7" onClick={() => history.back()}>
              Back
            </Button>
          )}
        </nav>
        {page}
      </div>
    </div>
  );
}

function useSkillwatchBadge() {
  const rpc = useRpc<typeof rpcContract>();
  const [count, setCount] = useState(0);
  const refetch = useCallback(() => {
    rpc.call("badge", null).then((r) => setCount(r.count), () => {});
  }, [rpc]);
  useEffect(refetch, [refetch]);
  useRealtime("changed", refetch);
  return count > 0 ? { count, label: `${count} new writes` } : null;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "skillwatch",
    title: "Skillwatch",
    icon: "Eye",
    path: "skillwatch",
    component: Skillwatch,
    experimental_useBadge: useSkillwatchBadge,
  });
});
