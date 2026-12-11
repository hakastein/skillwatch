import { useEffect, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { ReviewBar } from "./ui/components";
import { PANEL, parseRoute } from "./ui/data";
import { ReviewProvider } from "./ui/review";
import { CalibrationPage, FeedPage, MemoryPage, RulesPage, Sidebar, SkillPage } from "./ui/pages";
import "./ui/styles.css";

function Page({ subPath }: { subPath?: string }) {
  const route = parseRoute(subPath);
  const page =
    route.k === "skill" ? (
      <SkillPage name={route.arg} />
    ) : route.k === "memory" ? (
      <MemoryPage k={route.arg} />
    ) : route.k === "rules" ? (
      <RulesPage />
    ) : route.k === "calibration" ? (
      <CalibrationPage tab={route.arg} />
    ) : (
      <FeedPage />
    );
  return (
    <ReviewProvider>
      <main className="sw main">
        {page}
        <ReviewBar />
      </main>
    </ReviewProvider>
  );
}

function SidePanel({ subPath }: { subPath?: string }) {
  return <Sidebar route={parseRoute(subPath)} />;
}

function useBadge() {
  const rpc = useRpc<typeof rpcContract>();
  const [count, setCount] = useState(0);
  const [tick, setTick] = useState(0);
  useRealtime("changed", () => setTick((t) => t + 1));
  useEffect(() => {
    rpc.call("badge", null).then((r) => setCount(r.count), () => undefined);
  }, [tick]);
  return count > 0 ? { count, label: `${count} new writes` } : null;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL,
    title: "Skillwatch",
    icon: "Eye",
    path: PANEL,
    component: Page,
    experimental_sidebar: SidePanel,
    experimental_useBadge: useBadge,
  });
});
