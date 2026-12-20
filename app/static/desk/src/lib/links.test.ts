import { describe, it, expect } from 'vitest';
import { contentUrl } from './links';

describe('contentUrl', () => {
  it('links a page or blog post at its pinned version', () => {
    expect(contentUrl({ contentId: '10', type: 'page', pinnedVersion: 3 })).toBe('/wiki/pages/viewpage.action?pageId=10&pageVersion=3');
    expect(contentUrl({ contentId: '11', type: 'blogpost', pinnedVersion: 0 })).toBe('/wiki/pages/viewpage.action?pageId=11');
  });
  it('links a comment on its parent page, and gives no link for a comment without a parent', () => {
    expect(contentUrl({ contentId: '20', type: 'comment', parentId: '10' })).toBe('/wiki/pages/viewpage.action?pageId=10&focusedCommentId=20');
    expect(contentUrl({ contentId: '20', type: 'comment' })).toBeUndefined();
  });
});
