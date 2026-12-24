import { QueryClient, MutationCache } from "@tanstack/react-query";
import { isSessionExpired, showErrorToast } from "./error-messages";
import { retryUnlessNotFound } from "./query-retry";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: retryUnlessNotFound,
      // 別のタブでログインし直して戻ってきたら、切れていた読み込みだけをやり直す。
      refetchOnWindowFocus: (query) => isSessionExpired(query.state.error) && "always",
    },
  },
  mutationCache: new MutationCache({
    onError: (err, _vars, _ctx, mutation) => {
      // Forward-looking safety net: fires only for future mutations that omit their own onError, preventing double-toasting for those that define one.
      if (!mutation.options.onError) {
        showErrorToast(err);
      }
    },
  }),
});
