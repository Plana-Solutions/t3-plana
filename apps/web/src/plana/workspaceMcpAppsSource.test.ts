import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { WorkspaceMcpEventsError } from "./workspaceMcpHttp";
import { followWorkspaceMcpSource, getWorkspaceMcpAppsSnapshot } from "./workspaceMcpApps";

const http = vi.hoisted(() => ({
  fetch: vi.fn(),
  subscriptions: [] as Array<{
    readonly stop: ReturnType<typeof vi.fn>;
    readonly onError: (reason: WorkspaceMcpEventsError) => void;
  }>,
}));
vi.mock("./workspaceMcpHttp", () => ({
  workspaceMcpFetch: http.fetch,
  subscribeWorkspaceMcpEvents: (
    _onData: (data: string) => void,
    onError: (reason: WorkspaceMcpEventsError) => void,
  ) => {
    const stop = vi.fn();
    http.subscriptions.push({ stop, onError });
    return stop;
  },
}));

const ENDPOINT = "https://executor.example.test";

const answerWith = (slug: string) =>
  http.fetch.mockImplementation(() =>
    Promise.resolve(
      Response.json({ pages: [{ slug }], sidebarItemsBySlug: {}, status: { configured: true } }),
    ),
  );

const slugs = () => getWorkspaceMcpAppsSnapshot().pages.map((page) => page.slug);

describe("the workspace MCP apps store across environments", { concurrent: false }, () => {
  afterEach(() => {
    followWorkspaceMcpSource(null, "");
    http.fetch.mockReset();
    http.subscriptions.length = 0;
    vi.unstubAllGlobals();
  });

  const openStore = () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("EventSource", vi.fn());
  };

  it("resets, refetches and reopens the event stream when another environment has the same endpoint", async () => {
    openStore();
    answerWith("plana-mallar");
    followWorkspaceMcpSource("environment-a", ENDPOINT);
    await vi.waitFor(() => expect(slugs()).toEqual(["plana-mallar"]));
    expect(http.subscriptions).toHaveLength(1);

    answerWith("plana-lagstiftning");
    followWorkspaceMcpSource("environment-b", ENDPOINT);

    expect(slugs()).toEqual([]);
    expect(getWorkspaceMcpAppsSnapshot().loaded).toBe(false);
    expect(http.subscriptions[0]!.stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(slugs()).toEqual(["plana-lagstiftning"]));
    expect(getWorkspaceMcpAppsSnapshot().environmentId).toBe("environment-b");
    expect(http.subscriptions).toHaveLength(2);
    expect(http.subscriptions[1]!.stop).not.toHaveBeenCalled();
  });

  it("drops an answer from the environment it has left", async () => {
    openStore();
    const answers: Array<(slug: string) => void> = [];
    http.fetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          answers.push((slug) =>
            resolve(
              Response.json({
                pages: [{ slug }],
                sidebarItemsBySlug: {},
                status: { configured: true },
              }),
            ),
          );
        }),
    );
    followWorkspaceMcpSource("environment-a", ENDPOINT);
    followWorkspaceMcpSource("environment-b", ENDPOINT);
    expect(answers).toHaveLength(2);
    answers[1]!("plana-lagstiftning");
    await vi.waitFor(() => expect(slugs()).toEqual(["plana-lagstiftning"]));
    answers[0]!("plana-mallar");
    await Promise.resolve();

    expect(slugs()).toEqual(["plana-lagstiftning"]);
  });

  it("stops the event stream when the environment goes away, and keeps it on an endpoint change", async () => {
    openStore();
    answerWith("plana-mallar");
    followWorkspaceMcpSource("environment-a", ENDPOINT);
    await vi.waitFor(() => expect(http.subscriptions).toHaveLength(1));

    followWorkspaceMcpSource("environment-a", `${ENDPOINT}/other`);
    await vi.waitFor(() => expect(http.fetch).toHaveBeenCalledTimes(2));
    expect(http.subscriptions[0]!.stop).not.toHaveBeenCalled();

    followWorkspaceMcpSource(null, "");
    expect(http.subscriptions[0]!.stop).toHaveBeenCalledTimes(1);
    expect(slugs()).toEqual([]);
  });

  it("opens a new event stream on the next fetch after the server refused one", async () => {
    openStore();
    answerWith("plana-mallar");
    followWorkspaceMcpSource("environment-a", ENDPOINT);
    await vi.waitFor(() => expect(http.subscriptions).toHaveLength(1));

    http.subscriptions[0]!.onError("retrying");
    followWorkspaceMcpSource("environment-a", `${ENDPOINT}/second`);
    await vi.waitFor(() => expect(http.fetch).toHaveBeenCalledTimes(2));
    expect(http.subscriptions).toHaveLength(1);

    http.subscriptions[0]!.onError("refused");
    followWorkspaceMcpSource("environment-a", `${ENDPOINT}/third`);
    await vi.waitFor(() => expect(http.subscriptions).toHaveLength(2));
  });
});
