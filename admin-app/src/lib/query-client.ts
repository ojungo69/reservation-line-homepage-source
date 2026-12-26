import { QueryClient, MutationCache } from "@tanstack/react-query";
import { showErrorToast } from "./error-messages";
import { retryUnlessNotFound } from "./query-retry";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: retryUnlessNotFound,
      refetchOnWindowFocus: false,
    },
    // A write made offline fails at once, and says so. By default it would wait unseen, go out
    // whenever the network is back, and be lost when the page is closed before that.
    mutations: { networkMode: "always" },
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
