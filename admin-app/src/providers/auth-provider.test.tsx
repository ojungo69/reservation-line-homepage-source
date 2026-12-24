import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useContext, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthContext } from "./auth-context";
import { AuthProvider } from "./auth-provider";
import { api } from "@/lib/api-client";

afterEach(() => vi.unstubAllGlobals());

function renderAuth() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuthProvider><p>管理画面</p></AuthProvider>
    </QueryClientProvider>,
  );
}

describe("AuthProvider recovery", () => {
  it.each(["initial", "expired"])("offers same-origin reauthentication after an Access login redirect (%s)", async (phase) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const loginResponse = Response.error();
    Object.defineProperty(loginResponse, "type", { value: "opaqueredirect" });
    const fetchMock = vi.fn();
    if (phase === "expired") fetchMock.mockResolvedValueOnce(Response.json({ ok: true, admin: { role: "staff" } }));
    fetchMock.mockResolvedValue(loginResponse);
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><AuthProvider><p>保護された内容</p></AuthProvider></QueryClientProvider>);
    if (phase === "expired") {
      expect(await screen.findByText("保護された内容")).toBeTruthy();
      await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
    }
    expect((await screen.findByRole("link", { name: "再ログイン" })).getAttribute("href")).toBe(window.location.pathname);
    expect(screen.queryByText("保護された内容")).toBeNull();
  });

  it.each([
    [401, "/"],
    [403, "/cdn-cgi/access/logout"],
  ])("offers reauthentication for HTTP %s", async (status, path) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "forbidden" }, { status })));
    renderAuth();
    expect((await screen.findByRole("link", { name: "再ログイン" })).getAttribute("href")).toBe(path);
    expect(screen.queryByText("管理画面")).toBeNull();
  });

  describe("when another request finds the login gone", () => {
    function Screen() {
      const [isOpen, setIsOpen] = useState(true);
      return <><input aria-label="メモ" />{isOpen && <List />}<button onClick={() => setIsOpen(false)}>閉じる</button></>;
    }
    function List() {
      const { isError } = useQuery({ queryKey: ["list"], queryFn: () => api.get("/api/admin/reservations") });
      return <p>{isError ? "取得に失敗しました" : "一覧"}</p>;
    }
    const renderScreen = async (list: () => Response) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/admin/me" ? Response.json({ ok: true, admin: { role: "staff" } }) : list()));
      render(<QueryClientProvider client={client}><AuthProvider><Screen /></AuthProvider></QueryClientProvider>);
      return client;
    };

    it.each<[string, () => Response, string]>([
      ["401", () => Response.json({}, { status: 401 }), "/"],
      ["a refused token", () => Response.json({ reason: "admin_auth_failed" }, { status: 403 }), "/cdn-cgi/access/logout"],
    ])("offers the login on every screen and keeps what was typed (%s)", async (_name, list, path) => {
      await renderScreen(list);
      await userEvent.type(await screen.findByLabelText("メモ"), "書きかけ");
      expect((await screen.findByRole("link", { name: "再ログイン" })).getAttribute("href")).toBe(path);
      expect(screen.getByRole("alert").textContent).toContain("ログインの有効期限が切れた可能性があります");
      expect(screen.getByLabelText<HTMLInputElement>("メモ").value).toBe("書きかけ");
    });

    it("says nothing about the login for a missing permission or a failed server", async () => {
      let answer = Response.json({ reason: "forbidden" }, { status: 403 });
      const client = await renderScreen(() => answer);
      expect(await screen.findByText("取得に失敗しました")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "再ログイン" })).toBeNull();
      answer = Response.json({}, { status: 503 });
      await act(async () => { await client.invalidateQueries({ queryKey: ["list"] }); });
      expect(screen.queryByRole("link", { name: "再ログイン" })).toBeNull();
    });

    it("takes the offer back when the request works again, and when its screen is closed", async () => {
      let status = 401;
      const client = await renderScreen(() => Response.json({}, { status }));
      expect(await screen.findByRole("link", { name: "再ログイン" })).toBeTruthy();
      status = 200;
      await act(async () => { await client.invalidateQueries({ queryKey: ["list"] }); });
      await waitFor(() => { expect(screen.queryByRole("link", { name: "再ログイン" })).toBeNull(); });
      status = 401;
      await act(async () => { await client.invalidateQueries({ queryKey: ["list"] }); });
      expect(await screen.findByRole("link", { name: "再ログイン" })).toBeTruthy();
      await userEvent.click(screen.getByRole("button", { name: "閉じる" }));
      await waitFor(() => { expect(screen.queryByRole("link", { name: "再ログイン" })).toBeNull(); });
    });
  });

  it.each(["network", "server"])("retries a %s failure without calling it an authentication error", async (kind) => {
    const fetchMock = vi.fn();
    if (kind === "network") fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    else fetchMock.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }));
    fetchMock.mockResolvedValue(Response.json({ ok: true, admin: { email: "staff@example.invalid", role: "staff", storeId: "store-1", staffMemberId: null } }));
    vi.stubGlobal("fetch", fetchMock);
    renderAuth();
    expect(await screen.findByText("接続できませんでした")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "再ログイン" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "再取得" }));
    expect(await screen.findByText("管理画面")).toBeTruthy();
  });

  it("keeps an open draft when only the authentication refresh loses its connection", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, admin: { role: "staff" } }))
      .mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    render(<QueryClientProvider client={client}><AuthProvider><input aria-label="下書き" /></AuthProvider></QueryClientProvider>);
    await userEvent.setup().type(await screen.findByRole("textbox", { name: "下書き" }), "作業中");
    await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
    expect(await screen.findByText(/ログイン状態の更新に失敗しました/)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "下書き" }) as HTMLInputElement).value).toBe("作業中");
  });

  it("hides protected content when a previously authenticated account loses access", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, admin: { role: "staff" } }))
      .mockResolvedValue(Response.json({ error: "forbidden" }, { status: 403 })));
    render(<QueryClientProvider client={client}><AuthProvider><p>保護された内容</p></AuthProvider></QueryClientProvider>);
    expect(await screen.findByText("保護された内容")).toBeTruthy();
    await act(async () => { await client.invalidateQueries({ queryKey: ["auth", "me"] }); });
    expect(await screen.findByRole("link", { name: "再ログイン" })).toBeTruthy();
    expect(screen.queryByText("保護された内容")).toBeNull();
  });
});

function MenuChangeProbe() {
  const auth = useContext(AuthContext);
  return <p data-testid="menu-change">{String(auth?.menuChange)}</p>;
}

describe("AuthProvider menuChange", () => {
  it.each([
    [{ menuChange: true }, "true"],
    [{ menuChange: false }, "false"],
    [{}, "false"],
    [{ menuChange: "true" }, "false"],
    [{ menuChange: 1 }, "false"],
    [{ menuChange: null }, "false"],
  ])("reads /me %j as menuChange %s (only a real true turns it on)", async (extra, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ok: true, admin: { role: "staff" }, ...extra })));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider><MenuChangeProbe /></AuthProvider>
      </QueryClientProvider>,
    );
    expect((await screen.findByTestId("menu-change")).textContent).toBe(expected);
  });
});

function DirectManipulationProbe() {
  const auth = useContext(AuthContext);
  return <p data-testid="calendar-v2-direct">{String(auth?.calendarV2DirectManipulation)}</p>;
}

describe("AuthProvider calendarV2DirectManipulation", () => {
  it.each([
    [{ calendarV2: true, calendarV2DirectManipulation: true }, "true"],
    [{ calendarV2: true, calendarV2DirectManipulation: false }, "false"],
    [{ calendarV2: true }, "false"],
    [{ calendarV2: false, calendarV2DirectManipulation: true }, "false"],
    [{ calendarV2: true, calendarV2DirectManipulation: "true" }, "false"],
    [{ calendarV2: true, calendarV2DirectManipulation: 1 }, "false"],
    [{ calendarV2: true, calendarV2DirectManipulation: null }, "false"],
  ])("reads /me %j as calendarV2DirectManipulation %s (fail-closed)", async (extra, expected) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ok: true, admin: { role: "staff" }, ...extra })));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthProvider><DirectManipulationProbe /></AuthProvider>
      </QueryClientProvider>,
    );
    expect((await screen.findByTestId("calendar-v2-direct")).textContent).toBe(expected);
  });
});
