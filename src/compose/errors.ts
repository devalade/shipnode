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
  return issues.map((issue) => `${issue.resource}: ${issue.message} ${issue.hint}`).join('\n');
}
