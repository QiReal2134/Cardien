import { defineAsyncComponent } from 'vue';
import { isValidPostId } from '@shared/constants';
import type { PostItem } from '@web/api/client';

export const PostShareDialog = defineAsyncComponent(() => import('@web/components/PostShareDialog.vue'));

// List summaries lack the public-board check. The dialog verifies it before exposing any data.
export function canOfferShare(post: PostItem) {
  return isValidPostId(post.id) && post.status === 'published' && post.visibility === 'public'
    && post.publiclyVisible !== false;
}
