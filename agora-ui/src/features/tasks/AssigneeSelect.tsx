import type { AgentProfile } from '../agents/agentSessions';
import { INPUT } from './taskStyles';

export function AssigneeSelect({ profiles, value, onChange, disabled }: { profiles: AgentProfile[]; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <select className={INPUT} aria-label="Assignee agent" value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      <option value="">Unassigned</option>
      {profiles.map(p => <option key={p.id} value={p.name}>{p.name} ({p.adapter})</option>)}
    </select>
  );
}
