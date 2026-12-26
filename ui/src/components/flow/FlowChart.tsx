import { useEffect, useId, useRef } from "react";
import type { JobFlow } from "../../../../shared/job-flow";
import type { FlowUsage } from "../../../../shared/flow-usage";

// Each step is an HTML button, not text baked into the SVG. Paths to the next
// row run down the centre, skips run on the right, returns on the left.
const pitch = 96;
const y = (index: number) => 42 + index * pitch;
const rem = (n: number) => `${n / 16}rem`;

function connectors(flow: JobFlow, usage?: FlowUsage, aggregate = false) {
  const steps = flow.steps;
  const lanes: number[][] = [[], []];
  const edges = steps.flatMap(({ next }, from) => {
    const counts = usage?.steps[from];
    const paths = counts?.paths ?? next.map(({ to }) => ({ to, count: 0, detour: false }));
    return paths.flatMap(({ to, count, detour }) => {
      const dest = steps.findIndex((s) => s.id === to);
      if (dest === -1) return [];
      const when = next.find((edge) => edge.to === to)?.when;
      const label = !counts ? when : !count ? "" : aggregate
        ? `${Math.round(100 * count / counts.visits)}%` : count > 1 ? `×${count}` : "";
      return [{ from, dest, count, detour, label, when }];
    });
  });
  // Reuse each side lane as soon as its previous path has finished.
  edges.sort((a, b) => Math.min(a.from, a.dest) - Math.min(b.from, b.dest));
  const grouped = new Map<string, number>();
  const laneKey = ({ from, dest }: typeof edges[number]) => `${from}:${dest <= from ? "back" : dest === from + 1 ? "down" : "skip"}`;
  for (const edge of edges) grouped.set(laneKey(edge), 1 + (grouped.get(laneKey(edge)) ?? 0));
  return edges.map((edge) => {
    const { from, dest } = edge;
    const direct = dest === from + 1;
    const back = dest <= from;
    const side = back ? -1 : 1;
    const left = direct ? 50 : back ? 11 : 89;
    // A single label on a shared rail would misrepresent the other paths.
    const label = grouped.get(laneKey(edge)) === 1 ? edge.label : null;
    let d = `M250 ${y(from) + 24} V${y(dest) - 26}`;
    if (!direct) {
      const slots = lanes[back ? 0 : 1];
      const free = slots.findIndex((end) => end < Math.min(from, dest));
      const lane = free === -1 ? slots.length : free;
      slots[lane] = Math.max(from, dest);
      const endX = 250 + side * 140;
      const railX = 250 + side * (192 + (lane % 4) * 14);
      const a = y(from) + (back ? 10 : -10);
      const b = y(dest) + (back ? -10 : 10);
      const bend = (from === dest ? 10 : 24) * (back ? -1 : 1);
      d = `M${endX} ${a} Q${railX} ${a} ${railX} ${a + bend} V${b - bend} Q${railX} ${b} ${endX + side * 2} ${b}`;
    }
    const top = direct ? y(from) + pitch / 2 : from === dest ? y(from) : y(from) + (back ? -1 : 1) * 28;
    return { ...edge, d, left, top, label };
  });
}

export function FlowChart({ flow, selected, onSelect, usage, aggregate }: {
  flow: JobFlow;
  selected: string;
  onSelect: (id: string) => void;
  usage?: FlowUsage;
  aggregate?: boolean;
}) {
  const uid = useId();
  const scroll = useRef<HTMLDivElement>(null);
  const edges = connectors(flow, usage, aggregate);
  const selectedIndex = flow.steps.findIndex((s) => s.id === selected);
  useEffect(() => {
    const area = scroll.current;
    const node = area?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!area || !node) return;
    const top = node.offsetTop;
    if (top < area.scrollTop || top + node.offsetHeight > area.scrollTop + area.clientHeight) {
      area.scrollTop = top - (area.clientHeight - node.offsetHeight) / 2;
    }
  }, [selected, selectedIndex]);
  const height = y(flow.steps.length - 1) + 42;
  const active = (edge: typeof edges[number]) => usage ? edge.count > 0 : flow.steps[edge.from].id === selected;
  return (
    <div ref={scroll} className="max-h-[min(60vh,48rem)] min-w-0 overflow-auto rounded-xl border border-steel/45 bg-abyss/55">
      <div role="group" aria-label="Flow steps" className="relative mx-auto w-full max-w-[34rem]" style={{ height: rem(height) }}>
        <svg aria-hidden="true" viewBox={`0 0 500 ${height}`} preserveAspectRatio="none" className="pointer-events-none absolute inset-0 size-full">
          <defs>
            {(["fog", "amber"] as const).map((color) => (
              <marker key={color} id={`${uid}-${color}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M1,1 L9,5 L1,9" fill="none" stroke={`var(--color-${color})`} strokeWidth="1.8" strokeLinejoin="round" />
              </marker>
            ))}
          </defs>
          {edges.map((edge) => {
            const color = active(edge) ? "amber" : "fog";
            return <path key={`${edge.from}:${edge.dest}`} d={edge.d} fill="none" stroke={`var(--color-${color})`}
              opacity={active(edge) ? 1 : usage ? 0.35 : 0.72} strokeWidth={active(edge) ? 2 : 1.5}
              strokeDasharray={edge.detour ? "5 4" : undefined} markerEnd={`url(#${uid}-${color})`} />;
          })}
        </svg>
        {flow.steps.map((step, index) => {
          const count = usage?.steps[index]?.visits;
          return <button key={step.id} type="button" aria-pressed={selected === step.id} onClick={() => onSelect(step.id)}
            className="absolute left-[22%] flex h-12 w-[56%] cursor-pointer items-center gap-2 rounded-[10px] border border-steel bg-inkwell px-2.5 text-left text-[13px] font-semibold hover:border-bone focus-visible:z-10 aria-pressed:border-amber aria-pressed:bg-channel"
            style={{ top: rem(y(index) - 24) }} title={step.label}>
            <span aria-hidden className={`shrink-0 font-mono text-xs font-normal ${selected === step.id ? "text-amber" : "text-fog"}`}>{index + 1}</span>
            <span className="line-clamp-2 min-w-0 leading-tight wrap-anywhere">{step.label || "Untitled step"}</span>
            {count !== undefined && <span className={`ml-auto shrink-0 text-xs tabular-nums ${count ? "text-amber" : "text-fog"}`}>
              <span className="sr-only">Visits: </span>×{count}
            </span>}
          </button>;
        })}
        {edges.map((edge) => {
          if (!edge.label) return null;
          const source = flow.steps[edge.from];
          const description = `${source.label} → ${flow.steps[edge.dest].label}${edge.when ? `: ${edge.when}` : ""}${edge.detour ? " (detour)" : ""}`;
          return <button type="button" key={`${edge.from}:${edge.dest}`} title={description} aria-label={`Inspect ${description}`}
            className={`absolute grid min-h-11 min-w-8 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center text-xs font-semibold hover:text-bone ${edge.left === 50 ? "max-w-[58%]" : "max-w-[21%]"} ${active(edge) ? "text-amber" : "text-fog"}`}
            style={{ top: rem(edge.top), left: `${edge.left}%` }} onClick={() => onSelect(source.id)}>
            <span className="line-clamp-2 max-w-full min-w-0 rounded-md bg-midnight px-1 py-0.5 leading-tight wrap-anywhere">{edge.label}</span>
          </button>;
        })}
      </div>
    </div>
  );
}
