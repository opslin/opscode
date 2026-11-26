// The Conductor's dock island, built from assistant-ui elements (MIT): gates as Approval cards
// (with the stage's images and a feedback box) and the hand-off notes. The workers themselves are
// no longer drawn here: crew.js renders each one as a Worker box (src/renderer/workerbox.js).
// Data comes from crew.js (turn events Opscode already streams): no model tokens.

import { useState } from "react";
import { KeyRoundIcon } from "lucide-react";
import { ApprovalCard } from "@/components/assistant-ui/elements/approval-card";
import { ImageGallery, type GalleryImage } from "@/components/assistant-ui/elements/image-gallery";
import { AgentHandoff } from "@/components/assistant-ui/elements/agent-handoff";

export interface DockGate { id: string; title: string; stage: string; summary?: string; folder: string; modeName: string; emblem?: string; images: GalleryImage[] }
export interface DockHandoff { id: string; from: string; to: string; reason: string; carried: string[]; settled: boolean }
export interface DockSnapshot { gates: DockGate[]; handoffs: DockHandoff[] }
export interface DockHandlers { approve(id: string): void; sendBack(id: string, text: string): void; openChat(chatId: string): void }

function Gate({ g, on }: { g: DockGate; on: DockHandlers }) {
  const [text, setText] = useState("");
  const [asking, setAsking] = useState(false);
  return (
    <ApprovalCard
      className="max-w-none"
      data-gate={g.id}
      state="request"
      icon={<KeyRoundIcon className="size-4" />}
      title={`${g.stage} needs your OK`}
      subtitle={`${g.title} · ${g.modeName}`}
      {...(g.summary ? { description: g.summary } : {})}
      details={[{ label: "Files", value: `${g.folder}/` }]}
      allowOnceLabel="Approve"
      denyLabel={asking ? "Send back" : "Request changes"}
      onAllowOnce={() => on.approve(g.id)}
      onDeny={() => { if (!asking) setAsking(true); else if (text.trim()) on.sendBack(g.id, text.trim()); }}
    >
      {g.images.length ? <ImageGallery images={g.images} maxVisible={8} /> : null}
      {asking ? (
        <textarea
          autoFocus
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && text.trim()) { e.preventDefault(); on.sendBack(g.id, text.trim()); } }}
          placeholder="What should change? The Conductor sends the stage back with your words."
          className="bg-foreground/[0.04] dark:bg-foreground/[0.06] placeholder:text-muted-foreground w-full resize-none rounded-xl px-3.5 py-2.5 text-[13px] outline-none focus-visible:ring-1 focus-visible:ring-foreground/20"
        />
      ) : null}
    </ApprovalCard>
  );
}

export function Dock({ snap, on }: { snap: DockSnapshot; on: DockHandlers }) {
  if (!snap.gates.length && !snap.handoffs.length) return null;
  return (
    <div className="aui-island flex flex-col gap-2 pb-2" data-slot="opscode-dock">
      {snap.gates.map((g) => <Gate key={g.id} g={g} on={on} />)}
      {snap.handoffs.map((x) => <AgentHandoff key={x.id} data-handoff={x.id} className="max-w-none px-1" from={x.from} to={x.to} reason={x.reason} carried={x.carried} settled={x.settled} />)}
    </div>
  );
}
