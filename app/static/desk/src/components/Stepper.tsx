import { STEPS, type Step } from '../lib/copy';
import type { Progress } from '../lib/progress';

/** The four steps of a case. Never locked: any step opens at any time. */
export function Stepper({ progress, current, onSelect }: { progress: Progress; current: Step; onSelect: (s: Step) => void }) {
  return (
    <nav aria-label="Case steps">
      <ol className="dd-stepper">
        {STEPS.map((name, i) => {
          const st = progress.steps[name];
          const glyph = st.state === 'done' ? '\u2713' : st.state === 'attention' ? '!' : String(i + 1);
          return (
            <li key={name}>
              <button type="button" className="dd-step" data-state={st.state} data-current={name === current} aria-current={name === current ? 'step' : undefined} onClick={() => onSelect(name)}>
                <span className="dd-stepicon" aria-hidden>{glyph}</span>
                <span className="dd-steptext">
                  <span className="dd-stepname">{name}</span>
                  <span className="dd-stepsum" title={st.summary}>{st.summary}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
