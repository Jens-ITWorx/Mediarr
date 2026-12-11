import { DomainProfileStartpoints } from "../components/DomainProfileStartpoints.js";
import { ProfileEditor } from "../components/PolicyExperience.js";
import { ProfileComparison } from "../components/ProfileComparison.js";
import { AddDefaultsPanel } from "../components/AddDefaultsPanel.js";
import { AcquisitionOptInsPanel } from "../components/AcquisitionOptInsPanel.js";
import { PageHeader } from "../components/ui/index.js";
import { t } from "../i18n/messages.js";

export function QualityProfilesPage() {
  return (
    <div className="mx-auto w-full max-w-6xl px-5 pb-10 md:px-8">
      <section id="profiles" className="scroll-mt-6">
        <PageHeader
          eyebrow={t("settings.title")}
          title={t("settings.profiles.title")}
          subtitle={t("settings.profiles.subtitle")}
        />
        <div className="pt-4">
          <DomainProfileStartpoints />
          <ProfileComparison />
          <ProfileEditor mode="profile" presentation="workspace" />
          <AddDefaultsPanel />
          <AcquisitionOptInsPanel />
        </div>
      </section>
    </div>
  );
}
