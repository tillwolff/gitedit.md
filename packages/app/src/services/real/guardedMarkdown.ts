import { markdownRefusalError } from '@gitedit/markdown';
import type { RemoteApi } from '@gitedit/rpc';
import type { MarkdownWorkerApi } from '../../workers/api';
import type { PageParser } from '../../workers/parseGuard';

/**
 * The markdown worker behind the page check (R3-15, #186): every request that parses a page (Read, the Source
 * preview, the page diffs of Changes, Compare and History, the merge documents) has its texts checked by the main
 * thread's parse guard first, so no page somebody else wrote holds up the worker that renders every other page. A text
 * past the parser's limits rejects the request with the guard's `PARSE_ERROR` (the view shows it as an error); the
 * page view itself shows such a page as its Markdown source and never asks the worker to render it.
 */
export function guardMarkdownWorker(md: RemoteApi<MarkdownWorkerApi>, pages: PageParser): RemoteApi<MarkdownWorkerApi> {
  const admit = async (path: string, ...texts: (string | null | undefined)[]) => {
    for (const text of texts) {
      if (text === null || text === undefined) continue;
      const refusal = await pages.check(text);
      if (refusal) throw markdownRefusalError(refusal, path);
    }
  };
  const guarded: Pick<RemoteApi<MarkdownWorkerApi>, 'render' | 'diffPage' | 'mergeDocument'> = {
    async render(request, o) {
      await admit(request.path, request.text);
      return md.render(request, o);
    },
    async diffPage(request, o) {
      await admit(request.path, request.oldText, request.newText);
      return md.diffPage(request, o);
    },
    async mergeDocument(input) {
      if ('markers' in input) await admit(input.markers.path, input.markers.text);
      else await admit(input.path, input.base, input.mine, input.theirs);
      return md.mergeDocument(input);
    },
  };
  // The RPC client is a proxy (its methods are not own properties): everything else goes to it as it is.
  return new Proxy(md, {
    get: (target, key, receiver) =>
      typeof key === 'string' && Object.hasOwn(guarded, key) ? guarded[key as keyof typeof guarded] : Reflect.get(target, key, receiver),
  });
}
