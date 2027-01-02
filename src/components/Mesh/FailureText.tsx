import { SafeLink } from '../shared/SafeLink';

const GIT_PAGE = 'https://git-scm.com/downloads';

export function FailureText({ message }: { message: string }) {
  const [cause, ...rest] = message.split('\n');
  const [before, ...after] = rest.join('\n').split(GIT_PAGE);
  return (
    <>
      {cause}
      {rest.length > 0 && (
        <span className="mt-1 block whitespace-pre-wrap text-text-secondary">
          {before}
          {after.length > 0 && (
            <SafeLink url={GIT_PAGE} className="underline hover:text-text-primary">
              {GIT_PAGE}
            </SafeLink>
          )}
          {after.join(GIT_PAGE)}
        </span>
      )}
    </>
  );
}
