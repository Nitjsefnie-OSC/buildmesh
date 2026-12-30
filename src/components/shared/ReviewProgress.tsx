import type { ChangesetReview } from '../../hooks/useChangesetReview';
import type { ReviewStatus } from '../../lib/reviewMarks';

export const reviewWords = (status: ReviewStatus | null): string | null => {
  if (status === 'reviewed') return 'reviewed';
  return status === 'changed' ? 'changed since review' : null;
};

export const reviewCount = ({ reviewed, total }: ChangesetReview, partial: boolean): string =>
  `${reviewed} of ${total}${partial ? ' loaded files' : ''} reviewed`;

export function ReviewMark({ status }: { status: ReviewStatus | null }) {
  const words = reviewWords(status);
  if (words === null) return null;
  return (
    <span
      title={status === 'reviewed' ? 'Reviewed' : 'Changed since review'}
      className={status === 'reviewed' ? 'shrink-0 text-accent-green' : 'shrink-0 text-text-secondary'}
    >
      <span aria-hidden="true">{status === 'reviewed' ? '✓' : 're-review'}</span>
      <span className="sr-only">{words}</span>
    </span>
  );
}

export function ReviewProgress({ review, partial }: { review: ChangesetReview; partial: boolean }) {
  if (!review.started) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-micro text-text-secondary">
      <span data-testid="review-count">{reviewCount(review, partial)}</span>
      <button
        type="button"
        aria-pressed={review.remainingOnly}
        onClick={() => review.setRemainingOnly(!review.remainingOnly)}
        className={`min-h-[24px] shrink-0 rounded-md border border-border-subtle px-2 text-micro transition-colors ${
          review.remainingOnly
            ? 'bg-accent-cyan/10 text-text-primary'
            : 'text-text-secondary hover:bg-bg-card-hover hover:text-text-primary'
        }`}
      >
        Remaining only
      </button>
    </div>
  );
}
