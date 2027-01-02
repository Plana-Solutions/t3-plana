import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useState } from "react";
import { isPlanaAuthConfigured } from "../auth/planaAuthConfig";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { FolderImport } from "./FolderImport";
import { resolvePolicyApiUrl } from "./policyApiUrl";
import { onPropertyCreated } from "./propertyEnrichment";

const Property = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.String,
  sourceFolder: Schema.optionalKey(Schema.String),
});
const isPropertyPage = Schema.is(
  Schema.Struct({ view: Schema.Literal("property"), property: Property }),
);
const isNewPropertyPage = Schema.is(Schema.Struct({ view: Schema.Literal("new_property") }));
const isCreatedProperty = Schema.is(
  Schema.Struct({
    ...Property.fields,
    title: Schema.NonEmptyString,
    pageLink: Schema.Struct({ arguments: Schema.Struct({ id: Schema.NonEmptyString }) }),
    uploadAfterCreate: Schema.optionalKey(Schema.Boolean),
  }),
);

export function usePropertyPageActions({
  environmentId,
  appId,
  pageTool,
  active,
  data,
}: {
  environmentId: EnvironmentId;
  appId: string;
  pageTool: string;
  active: boolean;
  data: unknown;
}) {
  const navigate = useNavigate();
  const pendingCreation = useRef<{
    finish: (open: boolean) => void;
    upload?: Promise<void>;
  } | null>(null);
  const [upload, setUpload] = useState<{ id: string; folder: string; title: string } | null>(null);

  const propertyPage = pageTool === appId + ".show_property";
  const canCreate = propertyPage && isPlanaAuthConfigured() && !!resolvePolicyApiUrl();
  const creating = active && canCreate && isNewPropertyPage(data);
  const property = active && propertyPage && isPropertyPage(data) ? data.property : null;
  const showUpload =
    upload && (creating || (property?.id === upload.id && property.sourceFolder === upload.folder));
  if (upload && !showUpload) setUpload(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settle the creator's pending upload when its host page closes or moves into the background
  useEffect(() => {
    if (!creating) return;
    return () => pendingCreation.current?.finish(false);
  }, [creating]);
  return {
    canCreate,
    property,
    afterChange(name: string, saved: unknown, samePage: boolean) {
      const enrich = () =>
        void onPropertyCreated(appAtomRegistry, environmentId, appId, name, saved);
      if (
        samePage &&
        creating &&
        name === appId + ".properties.create" &&
        isCreatedProperty(saved) &&
        saved.pageLink.arguments.id === saved.id &&
        !pendingCreation.current
      ) {
        const finish = (open: boolean) => {
          // A cancelled PUT can leave earlier files waiting for classification.
          const completion = pendingCreation.current?.upload;
          pendingCreation.current = null;
          if (completion) void completion.then(enrich, enrich);
          else enrich();
          if (open)
            void navigate({
              to: "/$environmentId/pages/$pageTool",
              params: { environmentId, pageTool },
              search: { args: { id: saved.id } },
              replace: true,
            });
        };
        if (saved.uploadAfterCreate && saved.sourceFolder) {
          pendingCreation.current = { finish };
          setUpload({ id: saved.id, folder: saved.sourceFolder, title: saved.title });
        } else finish(true);
        return true;
      }
      enrich();
      return false;
    },

    openUpload(url: string) {
      if (
        canCreate &&
        property?.sourceFolder &&
        url === "ui://plana/upload/" + encodeURIComponent(property.id)
      ) {
        setUpload({ id: property.id, folder: property.sourceFolder, title: property.title });
        return true;
      }

      return false;
    },
    dialog: showUpload && (
      <FolderImport
        key={upload.id}
        environmentId={environmentId}
        app={appId}
        destination={{
          ...upload,
          afterCreate: creating
            ? (completion) => {
                if (pendingCreation.current) pendingCreation.current.upload = completion;
              }
            : undefined,
          close: () => {
            setUpload(null);
            pendingCreation.current?.finish(true);
          },
        }}
      />
    ),
  };
}
