// The new request form and the screen reference, apart from the workspace that owns their state.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { t } from "../src/i18n";
import { RequestCompose, ScreenReference } from "../src/workflow-compose";
import type { E5Config } from "../src/workflow-e5";

const lang = () => vi.stubGlobal("document", { documentElement: { lang: "en" } });
afterEach(() => vi.unstubAllGlobals());
const noop = () => {};
const done = async () => {};
const build = (digit: string) => ({ sourceSha: digit.repeat(40), sha256: digit.repeat(64) });
const screen = (route: string): E5Config => ({
  enabled: true,
  screen: `Screen ${route}`,
  route,
  base: build("a"),
});
const values = {
  title: "Faster export",
  objective: "o",
  result: "r",
  criteria: ["one", "two"],
  impacts: "",
};
const compose = (over: Partial<Parameters<typeof RequestCompose>[0]> = {}) =>
  renderToStaticMarkup(
    <RequestCompose
      fromWorkshop={false}
      values={values}
      titleRef={{ current: null }}
      screen={undefined}
      screenTarget={undefined}
      preview={null}
      busy={false}
      solo={false}
      onBackToDirect={noop}
      onChange={noop}
      onLinkScreen={noop}
      onUnlinkScreen={noop}
      onPrepare={noop}
      onConfirm={done}
      onTransmit={done}
      {...over}
    />,
  );

test("WORKFLOW-COMPOSE-01 a direct request shows its fields; a workshop packet is sent as it is", () => {
  lang();
  const direct = compose();
  expect(direct).toContain(t("workspace.direct"));
  expect(direct).toContain('value="Faster export"');
  expect(direct).toContain("one\ntwo");
  expect(direct).not.toContain(t("workspace.packetOnly"));
  const packet = compose({ fromWorkshop: true });
  expect(packet).toContain(t("workspace.fromWorkshop"));
  expect(packet).toContain(t("workspace.packetOnly"));
  expect(packet).not.toContain('value="Faster export"');
});

test("WORKFLOW-COMPOSE-02 a screen beside the form can be linked; a linked one can be unlinked", () => {
  lang();
  expect(compose()).not.toContain(t("workspace.linkScreen"));
  expect(compose({ screen: screen("/a") })).toContain(t("workspace.linkScreen"));
  const linked = compose({
    screen: screen("/a"),
    screenTarget: { kind: "verified_screen", route: "/a", ...build("a") } as never,
  });
  expect(linked).toContain(t("workspace.unlinkScreen"));
  expect(linked).not.toContain(t("workspace.linkScreen"));
  // A workshop packet is never bound to a screen.
  expect(compose({ fromWorkshop: true, screen: screen("/a") })).not.toContain(
    t("workspace.linkScreen"),
  );
});

test("WORKFLOW-COMPOSE-03 the screen choice appears only when the catalogue has several screens", () => {
  lang();
  const reference = (screens: E5Config[] | undefined) =>
    renderToStaticMarkup(
      <ScreenReference
        projectId="p"
        screen={screen("/a")}
        screens={screens}
        busy={false}
        perform={(async () => undefined) as never}
        onRoute={noop}
        onRequestChange={undefined}
      />,
    );
  expect(reference(undefined)).not.toContain('id="e6-screen-route"');
  expect(reference([screen("/a")])).not.toContain('id="e6-screen-route"');
  const several = reference([screen("/a"), screen("/b")]);
  expect(several).toContain('id="e6-screen-route"');
  expect(several).toContain("Screen /b · /b");
});
