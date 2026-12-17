import { Data } from 'effect';

export interface CompositionIssue {
  readonly resource: string;
  readonly message: string;
  readonly hint: string;
}

export class CompositionInvalid extends Data.TaggedError('CompositionInvalid')<{
  readonly issues: ReadonlyArray<CompositionIssue>;
}> {}

export function describeCompositionIssues(issues: ReadonlyArray<CompositionIssue>): string {
  return issues
    .map((issue) => {
      const message = issue.message.endsWith('.') ? issue.message : `${issue.message}.`;
      const hint = issue.hint.trim();
      if (hint.length === 0) {
        return `${issue.resource}: ${message}`;
      }
      const capitalized = hint.charAt(0).toUpperCase() + hint.slice(1);
      const sentence = capitalized.endsWith('.') ? capitalized : `${capitalized}.`;
      return `${issue.resource}: ${message} ${sentence}`;
    })
    .join('\n');
}
