import { setRequestLocale, getTranslations } from "next-intl/server";
import type { Metadata } from "next";
import ToolPageShell from "@/components/tool-page-shell";
import VideoWorkbench from "@/components/video-workbench";

export async function generateMetadata({
  params,
}: PageProps<"/[locale]/video-convert">): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "tools.video" });
  return { title: `${t("name")} — ChobiKit`, description: t("pageDescription") };
}

export default async function VideoConvertPage({
  params,
}: PageProps<"/[locale]/video-convert">) {
  const { locale } = await params;
  setRequestLocale(locale);
  return (
    <ToolPageShell toolId="video">
      <VideoWorkbench />
    </ToolPageShell>
  );
}
