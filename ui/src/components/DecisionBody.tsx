import { decisionLabel } from "@/lib/decisionLabel";

/** Treat job text as literal, never Markdown or HTML. Only link matching local run/job IDs. */
function Literal({ text }: { text: string }) {
  return <>{text.split(/(\[(?:Run|Job) #\d+\]\(\/(?:runs|jobs)\/\d+\))/).map((part, index) => {
    const target = /^\[(Run|Job) #(\d+)\]\(\/(runs|jobs)\/\2\)$/.exec(part);
    return target && target[3] === target[1].toLowerCase() + "s"
      ? <a key={index} href={`${target[3]}/${target[2]}`} className="text-amber underline underline-offset-2" target="_blank" rel="noreferrer noopener">{target[1]} #{target[2]}</a>
      : part;
  })}</>;
}

/** The extension sends human-readable text even to older clients. Enhance only complete,
 * recognizable lines. Never drop an unfamiliar field, warning, command or selected item. */
export function DecisionBody({ title, message }: { title: string; message: string }) {
  const known = decisionLabel(title) !== "Confirm";
  const detail = known && /\n\n(Release instructions|Instructions|Reply|Task|Report|Question):\n/.exec(message);
  const instructions = detail ? message.slice(detail.index + detail[0].length) : "";
  const rawMain = detail && instructions ? message.slice(0, detail.index) : message;
  const technical: string[] = [];
  const main = known
    ? rawMain.split("\n").filter(line => {
        if (/^(?:Branch|Check|Agent): /.test(line)) {
          technical.push(line);
          return false;
        }
        return true;
      }).join("\n")
    : rawMain;
  const blocks = known ? main.split(/(^• [^\n]*(?:\n• [^\n]*)*)/m) : [main];
  const hasDetails = Boolean((detail && instructions) || technical.length);
  const summaryLabel = detail && instructions ? `View ${detail[1].toLowerCase()}` : "View technical details";
  return <div className="grid min-w-0 gap-3 text-sm leading-relaxed wrap-anywhere">
    {blocks.map((block, i) => {
      if (!block.trim()) return null;
      const lines = block.trim().split("\n");
      if (!known || !lines.every(line => line.startsWith("• "))) {
        const text = block.replace(/^\n+|\n+$/g, "");
        const group = known && /(?:^|\n\n)([^\n]+) \(job #(\d+)\)$/.exec(text);
        if (group) return <div key={i} className="grid gap-4">
          {group.index > 0 && <p className="whitespace-pre-wrap"><Literal text={text.slice(0, group.index)} /></p>}
          <p className="font-semibold">{group[1]} <a className="ml-1 text-[13px] font-normal text-fog underline underline-offset-2" href={`jobs/${group[2]}`} target="_blank" rel="noreferrer noopener">Job #{group[2]}</a></p>
        </div>;
        return <p key={i} className="whitespace-pre-wrap"><Literal text={text} /></p>;
      }
      return <ul key={i} className="divide-y divide-steel/40">
        {lines.map((line, j) => {
          const row = /^• (.+) — ([^.\n]+)\. (\[Run #(\d+)\]\(\/runs\/\4\))$/.exec(line);
          return <li key={j} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 first:pt-0 last:pb-0">
            {row ? <>
              <span className="min-w-0 flex-[1_1_15rem]">{row[1]}</span>
              <span className="text-[13px] text-fog">{row[2]}</span>
              <span className="text-[13px]"><Literal text={row[3]} /></span>
            </> : <Literal text={line.slice(2)} />}
          </li>;
        })}
      </ul>;
    })}
    {hasDetails && <details>
      <summary className="w-fit cursor-pointer py-1.5 font-medium text-amber">{summaryLabel}</summary>
      {technical.length > 0 && <p className="mt-1 whitespace-pre-wrap text-fog"><Literal text={technical.join("\n")} /></p>}
      {detail && instructions && <p className="mt-1 whitespace-pre-wrap">{instructions}</p>}
    </details>}
  </div>;
}
