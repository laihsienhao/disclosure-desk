/**
 * Site-relative link to an item at its request-time version; comments link to their parent page.
 * A comment without a known parent gets no link (a pageId=<commentId> URL would be wrong).
 */
export function contentUrl(i: { contentId: string; type: string; parentId?: string; pinnedVersion?: number }): string | undefined {
  if (i.type === 'comment') {
    return i.parentId ? `/wiki/pages/viewpage.action?pageId=${encodeURIComponent(i.parentId)}&focusedCommentId=${encodeURIComponent(i.contentId)}` : undefined;
  }
  return `/wiki/pages/viewpage.action?pageId=${encodeURIComponent(i.contentId)}${i.pinnedVersion && i.pinnedVersion > 0 ? `&pageVersion=${i.pinnedVersion}` : ''}`;
}
