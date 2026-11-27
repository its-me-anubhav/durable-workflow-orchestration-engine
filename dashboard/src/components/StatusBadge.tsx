import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  PauseCircle,
  PlayCircle,
  XCircle,
} from 'lucide-react';

interface StatusBadgeProps {
  status: string;
  size?: 'sm' | 'md';
}

export function StatusBadge({ status, size = 'md' }: StatusBadgeProps) {
  const normalized = status.toUpperCase();

  const icon = (() => {
    switch (normalized) {
      case 'COMPLETED':
      case 'SUCCEEDED':
        return <CheckCircle2 size={13} />;
      case 'RUNNING':
        return <PlayCircle size={13} />;
      case 'PAUSED':
        return <PauseCircle size={13} />;
      case 'FAILED':
      case 'TIMED_OUT':
        return <AlertTriangle size={13} />;
      case 'CANCELLED':
        return <XCircle size={13} />;
      default:
        return <Clock size={13} />;
    }
  })();

  return (
    <span className={`badge badge-${normalized.toLowerCase()} badge-${size}`}>
      {icon}
      <span>{normalized}</span>
    </span>
  );
}
