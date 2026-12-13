import type { Metadata } from "next";
import { SophieExperience } from "@/components/sophie/SophieExperience";

export const metadata: Metadata = {
  title: { absolute: "taeQlee" },
};

export default function HomePage() {
  return <SophieExperience />;
}
