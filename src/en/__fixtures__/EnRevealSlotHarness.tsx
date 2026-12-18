import { mount, Text, View } from "nsh";
import { AppShell } from "../../shell/index.ts";
import { createEnShellSlots } from "../EnWorkspace.tsx";

export function EnRevealSlotHarness() {
  const enSlots = createEnShellSlots({
    renderRevealStep: (ctx) => (
      <View testID="custom-pr8-reveal-slot" style={{ padding: 16, gap: 12 }}>
        <Text testID="custom-reveal-segment-id">{`reveal:${ctx.segment.id}`}</Text>
        <Text testID="custom-reveal-rating">
          {`rating:${ctx.record?.selfRating ?? "none"}`}
        </Text>
        <Text testID="custom-reveal-choice">
          {`choice:${ctx.record?.keywordChoiceIndex ?? -1}`}
        </Text>
        <Text testID="custom-reveal-persisted">
          {`persisted:${ctx.persisted}`}
        </Text>
        <View testID="custom-reveal-back-blind" onPress={ctx.onBackToBlind}>
          <Text>返回盲听</Text>
        </View>
        <View testID="custom-reveal-next" onPress={ctx.onNextSegment}>
          <Text>下一段</Text>
        </View>
      </View>
    ),
  });

  return (
    <AppShell
      slots={{
        renderEnWorkspace: enSlots.renderEnWorkspace,
        renderEnSidebarExtra: enSlots.renderEnSidebarExtra,
      }}
    />
  );
}

mount(EnRevealSlotHarness);
