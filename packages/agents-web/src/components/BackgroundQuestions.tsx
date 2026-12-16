import { useState } from "react";
import { ChevronDown, ChevronUp, MessageCircleQuestion } from "lucide-react";
import type { QuestionAnswer, QuestionGroupState } from "../types";
import type { QuestionDraftByIndex, QuestionDraftMap } from "../session-cache";
import { QuestionCard } from "./QuestionCard";

/** Open background questions live above the composer instead of inside the conversation. */
export function BackgroundQuestions({ groups, busyId, drafts, onAnswer, onDismiss, onDraftChange }: { groups: QuestionGroupState[]; busyId?: string; drafts: QuestionDraftMap; onAnswer: (toolCallId: string, answers: QuestionAnswer[]) => void; onDismiss: (toolCallId: string) => void; onDraftChange: (toolCallId: string, drafts: QuestionDraftByIndex) => void }) {
  const [collapsed, setCollapsed] = useState(true);
  if (groups.length === 0) return null;
  const first = groups[0];
  const firstQuestion = first?.questions[0];
  const preview = firstQuestion ? `${first.token ? `${first.token} · ` : ""}${firstQuestion.header || firstQuestion.question}` : "";
  return <section className={`composer-questions ${collapsed ? "collapsed" : "expanded"}`} aria-label="Open questions">
    <div className="composer-questions-head">
      <button type="button" className="composer-questions-toggle" aria-expanded={!collapsed} title={collapsed ? "Expand questions" : "Collapse questions"} onClick={() => setCollapsed((value) => !value)}>
        <MessageCircleQuestion size={14} />
        <strong>Questions</strong>
        <span>{groups.length === 1 ? "1 open" : `${groups.length} open`}</span>
        {collapsed && preview && <span className="composer-questions-preview">{preview}</span>}
        {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
      </button>
      <button type="button" className="questions-close-all" disabled={Boolean(busyId)} onClick={() => groups.forEach((group) => onDismiss(group.toolCallId))}>Close all</button>
    </div>
    {!collapsed && <div className="composer-question-list">
      {groups.map((group) => <QuestionCard key={group.toolCallId} group={group} busy={busyId === group.toolCallId} drafts={drafts[group.toolCallId]} onDraftsChange={(next) => onDraftChange(group.toolCallId, next)} submitLabel="Send answer" dismissLabel="Close" onSubmit={(answers) => onAnswer(group.toolCallId, answers)} onDismiss={() => onDismiss(group.toolCallId)} onClose={() => onDismiss(group.toolCallId)} />)}
    </div>}
  </section>;
}
