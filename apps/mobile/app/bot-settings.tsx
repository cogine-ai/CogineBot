import type {
  AgentSkillCatalogEntry,
  BotAudience,
  BotRole,
  ComputerMode,
  ReadAloudEffective,
  ThinkingLevel,
  VoiceInfo,
} from "@rakazo/contracts";
import {
  BOT_CHAT_PROFILE_FIELDS,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  BotSettingsExportSchema,
  isBotInstructionsConflict,
  isReadAloudConflict,
  normalizeCreateBotProfile,
} from "@rakazo/contracts";
import {
  catalogPickerItems,
  connectedModelChoices,
  credentialForModel,
  effectiveDefaultModelCredential,
  GAZE_BOT_COLORS,
  modelOptionKey,
  resolveBotModelOption,
  resolveSelectableModelId,
  toggleBotSkill,
} from "@rakazo/core";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import type { Voice } from "expo-speech";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { BotAvatar } from "../components/bot-avatar";
import { BotAvatarFields } from "../components/bot-avatar-fields";
import { BotRolePicker, botRoleLabels } from "../components/bot-role-picker";
import { ComputerModePicker } from "../components/computer-mode-picker";
import { glassHeaderOptions } from "../components/glass-title";
import type { MenuPickerChoice } from "../components/menu-picker";
import { MenuPicker, MenuPickerMenu } from "../components/menu-picker";
import { ModelPicker } from "../components/model-picker";
import { NativeActionButton } from "../components/native-action-button";
import { NativeSwitch } from "../components/native-switch";
import { NativeSymbol } from "../components/native-symbol";
import { PrivateRemindersSection } from "../components/private-reminders";
import { Chevron } from "../components/row-accessories";
import { SettingsRow } from "../components/settings-group";
import { trailingHeaderOptions } from "../components/sheet-header";
import { TeamAccessSection } from "../components/space-members";
import { TeamMemorySection } from "../components/team-memory";
import type { MobileBot, MobileMe, MobileModel, MobileModelCredential } from "../lib/api";
import { rpc } from "../lib/api";
import { artifactShareFileName } from "../lib/artifact-file";
import { deviceVoices, setVoiceForBot, voiceForBot, voiceLabel } from "../lib/bot-voices";
import { COMPUTER_LIFECYCLE_TIMEOUT_MS } from "../lib/computer";
import { loadDeviceVoiceEnabled } from "../lib/device-voice";
import { shareDocument } from "../lib/document-export";
import { useI18n } from "../lib/i18n";
import { mobileScopeKey, subscribeMobileScope } from "../lib/mobile-scope";
import { thinkingLevelLabel } from "../lib/model-catalog";
import { native, useMobileTokens } from "../lib/native";
import { pickBotAvatar } from "../lib/pick-bot-avatar";
import { useSpaceSettings } from "../lib/space-settings";
import { errorText } from "../lib/user-error";
import { stopVoicePlayback } from "../lib/voice";

const NativeBotPackageTools = lazy(() =>
  import("../components/bot-package-tools").then((module) => ({
    default: module.NativeBotPackageTools,
  })),
);
const NativeDeploymentTransferTools = lazy(() =>
  import("../components/deployment-transfer-tools").then((module) => ({
    default: module.NativeDeploymentTransferTools,
  })),
);

type BotSettingsRecord = MobileBot & {
  role?: BotRole;
  description?: string;
  instructions?: string;
};

export default function BotSettingsScreen() {
  const { botId } = useLocalSearchParams<{ botId: string }>();
  const scope = useSyncExternalStore(subscribeMobileScope, mobileScopeKey, mobileScopeKey);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  return (
    <BotSettings
      key={JSON.stringify([scope, botId])}
      botId={botId}
      advancedOpen={advancedOpen}
      toggleAdvanced={() => setAdvancedOpen((open) => !open)}
    />
  );
}

function BotSettings({
  botId,
  advancedOpen,
  toggleAdvanced,
}: {
  botId: string;
  advancedOpen: boolean;
  toggleAdvanced: () => void;
}) {
  const tokens = useMobileTokens();
  const { t } = useI18n();
  const router = useRouter();
  const [bot, setBot] = useState<BotSettingsRecord | null>(null);
  const { rpc: settingsRpc, isCurrent: settingsCurrent } = useSpaceSettings(bot?.spaceId);
  const [shared, setShared] = useState(false);
  const [restricted, setRestricted] = useState(false);
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [instructions, setInstructions] = useState("");
  const [roleDraft, setRoleDraft] = useState<BotRole>();
  const managedTeam = bot?.chatAccess?.kind === "creator" && bot.chatAccess.managed;
  const role = managedTeam ? bot.role : (roleDraft ?? bot?.role);
  const [color, setColor] = useState<string>(GAZE_BOT_COLORS[0]);
  const [pickingPhoto, setPickingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState(false);
  const choosingPhoto = useRef(false);
  const saving = useRef(false);
  const [exporting, setExporting] = useState(false);
  const exportRequest = useRef<symbol | null>(null);
  const [computerMode, setComputerMode] = useState<ComputerMode>("team");
  const [packageOpen, setPackageOpen] = useState(false);
  const [modelKey, setModelKey] = useState("");
  const [modelRevision, setModelRevision] = useState<number | undefined>();
  const [thinkingLevel, setThinkingLevel] = useState("");
  const [autoSpeak, setAutoSpeak] = useState<boolean | null>(false);
  const wantsSpaceDefault = autoSpeak === null;
  const [effectiveReadAloud, setEffectiveReadAloud] = useState<ReadAloudEffective | null>(null);
  const [readAloudLoadError, setReadAloudLoadError] = useState(false);
  const [readAloudLoadRevision, setReadAloudLoadRevision] = useState(0);
  useEffect(() => {
    setEffectiveReadAloud(null);
    setReadAloudLoadError(false);
    if (!botId || bot?.id !== botId || !wantsSpaceDefault) return;
    const controller = new AbortController();
    void rpc<ReadAloudEffective>(
      "preferences/readAloudForBot",
      { botId, previewSpaceDefault: true },
      { signal: controller.signal },
    )
      .then((value) => {
        if (!controller.signal.aborted) setEffectiveReadAloud(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setReadAloudLoadError(true);
      });
    return () => controller.abort();
  }, [botId, bot?.id, wantsSpaceDefault, bot?.readAloudRevision, readAloudLoadRevision]);
  const [credentials, setCredentials] = useState<MobileModelCredential[]>([]);
  const [catalog, setCatalog] = useState<MobileModel[]>([]);
  const [me, setMe] = useState<MobileMe | null>(null);
  const [modelLoadAttempt, setModelLoadAttempt] = useState(0);
  const [modelMetaReady, setModelMetaReady] = useState(false);
  const [modelMetaError, setModelMetaError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [instructionsConflict, setInstructionsConflict] = useState(false);
  const [deviceVoiceEnabled, setDeviceVoiceEnabled] = useState<boolean | null>(null);
  const [hostedVoices, setHostedVoices] = useState<VoiceInfo[]>([]);
  const [hostedVoiceId, setHostedVoiceId] = useState("");
  const [voices, setVoices] = useState<Voice[]>([]);
  const [voiceId, setVoiceId] = useState<string | undefined>();
  const savedVoiceId = useRef<string | undefined>(undefined);
  const voiceChoice = useRef(0);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [skills, setSkills] = useState<AgentSkillCatalogEntry[]>([]);
  useEffect(() => {
    setSkills([]);
    if (!advancedOpen || !bot?.spaceId) return;
    const controller = new AbortController();
    void settingsRpc<AgentSkillCatalogEntry[]>(
      "agentSkills/list",
      {},
      { signal: controller.signal },
    )
      .then((entries) => {
        if (!controller.signal.aborted && settingsCurrent()) setSkills(entries);
      })
      .catch(() => {
        if (!controller.signal.aborted && settingsCurrent()) setError(t("Could not load skills."));
      });
    return () => controller.abort();
  }, [advancedOpen, bot?.spaceId, settingsRpc, settingsCurrent, t]);
  async function changeSkills(skillIds: string[] | null) {
    if (pending || !bot || saving.current || !settingsCurrent()) return;
    const lifetime = botLifetime.current;
    const current = () => lifetime === botLifetime.current && settingsCurrent();
    setPending(true);
    setError(null);
    try {
      const updated = await settingsRpc<BotSettingsRecord>("bots/update", { botId, skillIds });
      if (current())
        setBot((previous) =>
          previous?.id === updated.id ? { ...previous, skillIds: updated.skillIds } : previous,
        );
    } catch (err) {
      if (current()) setError(errorText(err, t("Could not save")));
    } finally {
      if (current()) setPending(false);
    }
  }
  const [pending, setPending] = useState(false);
  const botLifetime = useRef(0);
  const accessUnknown = useRef(false);
  useLayoutEffect(() => {
    botLifetime.current += 1;
    return () => {
      botLifetime.current += 1;
    };
  }, [botId]);

  const loadSettings = useCallback((next: BotSettingsRecord) => {
    accessUnknown.current = false;
    setBot(next);
    setModelRevision(undefined);
    setRoleDraft(undefined);
    setName(next.name);
    setTitle(next.title);
    setDescription(next.description ?? "");
    setInstructions(next.instructions ?? "");
    setInstructionsConflict(false);
    setColor(next.color);
    setComputerMode(next.computerMode);
    setModelKey(
      next.modelProvider && next.modelId
        ? modelOptionKey(next.modelProvider, next.modelId, next.modelCredentialId ?? undefined)
        : "",
    );
    setThinkingLevel(next.thinkingLevel ?? "");
    setAutoSpeak(next.autoSpeakInherited ? null : next.autoSpeak);
    setHostedVoiceId(next.voiceId ?? "");
  }, []);

  useEffect(() => {
    if (!botId) return;
    let cancelled = false;
    setBot(null);
    setPending(false);
    setError(null);
    setInstructionsConflict(false);
    void rpc<BotSettingsRecord>("bots/get", { botId })
      .then((next) => {
        if (cancelled) return;
        if (next.chatAccess?.kind === "member") {
          router.back();
          return;
        }
        setShared(next.chatAccess?.shared ?? false);
        setRestricted(false);
        loadSettings(next);
      })
      .catch((err) => {
        if (!cancelled) setError(errorText(err, t("Could not load bot")));
      });
    return () => {
      cancelled = true;
    };
  }, [botId, loadSettings]);

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void Promise.all([
      rpc<MobileMe>("me", {}, options),
      rpc<MobileModel[]>("models/list", {}, options),
      rpc<MobileModelCredential[]>("models/credentials", { includeBotModels: true }, options),
    ])
      .then(([nextMe, nextCatalog, nextCredentials]) => {
        if (controller.signal.aborted) return;
        setMe(nextMe);
        setCatalog(nextCatalog);
        setCredentials(nextCredentials);
        setModelMetaError(null);
        setModelMetaReady(true);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setModelMetaReady(false);
        setModelMetaError(errorText(err, t("Could not load model settings")));
      });
    return () => controller.abort();
  }, [t, botId, modelLoadAttempt]);

  const connectedOptions = useMemo(
    () => connectedModelChoices(credentials, catalog),
    [catalog, credentials],
  );
  const selectedModel = resolveBotModelOption(modelKey, credentials, catalog);
  const selectedModelKey = selectedModel
    ? modelOptionKey(selectedModel.provider, selectedModel.modelId, selectedModel.modelCredentialId)
    : "";

  const effectiveProvider = selectedModel?.provider ?? me?.defaultProvider ?? null;
  const effectiveModelId = selectedModel?.modelId ?? me?.defaultModel ?? null;
  const effectiveEntry =
    effectiveProvider && effectiveModelId
      ? catalog.find(
          (entry) =>
            entry.provider === effectiveProvider &&
            resolveSelectableModelId(catalog, entry.provider, entry.id) === effectiveModelId,
        )
      : undefined;
  const effectiveCredential = selectedModel
    ? credentialForModel(
        credentials,
        effectiveProvider,
        effectiveModelId,
        selectedModel.modelCredentialId,
      )
    : effectiveDefaultModelCredential(credentials, me?.defaultModelCredentialId);
  const thinkingOptions = (
    effectiveCredential?.thinkingLevels ??
    effectiveEntry?.thinkingLevels ??
    []
  ).filter((level) => level !== "off");

  const spaceDefaultLabel = me?.defaultModel
    ? `${t("Space default")} (${catalogLabel(catalog, me.defaultProvider, me.defaultModel) ?? me.defaultModel})`
    : t("Space default");

  const thinkingChoices: MenuPickerChoice[] = useMemo(
    () => [
      { key: "", label: me?.thinkingDefaultsAvailable ? t("Default") : t("Default (medium)") },
      ...thinkingOptions.map((level) => ({
        key: level,
        label: thinkingLevelLabel(level, t),
      })),
    ],
    [t, thinkingOptions, me?.thinkingDefaultsAvailable],
  );

  function selectModel(key: string) {
    if (key === selectedModelKey) return;
    setModelRevision(connectedOptions.find((option) => option.key === key)?.connectionRevision);
    setModelKey(key);
    setThinkingLevel("");
  }

  function applyVoices(available: Voice[], assigned: string | undefined) {
    setVoices(available);
    savedVoiceId.current = assigned;
    setVoiceId(assigned);
    setVoiceError(null);
  }

  function failVoices() {
    setVoices([]);
    setVoiceError(t("Could not load voices"));
  }

  useFocusEffect(
    useCallback(() => {
      let current = true;
      void loadDeviceVoiceEnabled()
        .then((enabled) => {
          if (current) setDeviceVoiceEnabled(enabled);
        })
        .catch(() => {
          if (current) setDeviceVoiceEnabled(null);
        });
      return () => {
        current = false;
      };
    }, []),
  );

  useEffect(() => {
    if (!botId || !deviceVoiceEnabled) return;
    let current = true;
    void Promise.all([deviceVoices(), voiceForBot(botId)])
      .then(([available, assigned]) => {
        if (!current) return;
        applyVoices(available, assigned);
      })
      .catch(() => {
        if (!current) return;
        failVoices();
      });
    return () => {
      current = false;
    };
  }, [botId, deviceVoiceEnabled, t]);

  useEffect(() => {
    setHostedVoices([]);
    if (!botId || deviceVoiceEnabled !== false) return;
    const controller = new AbortController();
    void rpc<VoiceInfo[]>("voice/voices", {}, { signal: controller.signal })
      .then((available) => {
        if (!controller.signal.aborted) setHostedVoices(available);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [botId, deviceVoiceEnabled]);

  async function chooseVoice(voice: Voice) {
    if (!botId) return;
    // Picking a voice cuts off a reply in progress before the sample starts.
    stopVoicePlayback();
    const choice = ++voiceChoice.current;
    setVoiceId(voice.identifier);
    setError(null);
    try {
      await setVoiceForBot(botId, voice.identifier);
      savedVoiceId.current = voice.identifier;
    } catch {
      if (choice !== voiceChoice.current) return;
      setVoiceId(savedVoiceId.current);
      setError(t("Could not save that voice"));
      return;
    }
    if (choice !== voiceChoice.current) return;
    try {
      const Speech = await import("expo-speech");
      if (choice !== voiceChoice.current) return;
      await Speech.stop();
      if (choice !== voiceChoice.current) return;
      const sampleName = name.trim();
      Speech.speak(
        sampleName ? t("Hi, I'm {name}.", { name: sampleName }) : t("Hi, this is how I'll sound."),
        { voice: voice.identifier },
      );
    } catch {
      // The choice is already saved. A sample that cannot play is not a failed save.
    }
  }

  const currentVoice = voices.find((voice) => voice.identifier === voiceId);
  const currentVoiceLabel = currentVoice ? voiceLabel(currentVoice) : t("Default");

  async function retryDeviceVoices() {
    if (!botId) return;
    try {
      const [available, assigned] = await Promise.all([deviceVoices(), voiceForBot(botId)]);
      applyVoices(available, assigned);
    } catch {
      failVoices();
    }
  }

  function changeAvatar(value: string) {
    if (pending || choosingPhoto.current || saving.current || !settingsCurrent()) return;
    setPhotoError(false);
    setColor(value);
  }

  async function choosePhoto() {
    if (
      !bot ||
      bot.id !== botId ||
      pending ||
      choosingPhoto.current ||
      saving.current ||
      !settingsCurrent()
    )
      return;
    const lifetime = botLifetime.current;
    const current = () => lifetime === botLifetime.current && settingsCurrent();
    choosingPhoto.current = true;
    setPickingPhoto(true);
    setPhotoError(false);
    try {
      const value = await pickBotAvatar(current);
      if (value && current()) setColor(value);
    } catch {
      if (current()) setPhotoError(true);
    } finally {
      choosingPhoto.current = false;
      if (current()) setPickingPhoto(false);
    }
  }

  useFocusEffect(
    useCallback(
      () => () => {
        exportRequest.current = null;
        setExporting(false);
      },
      [],
    ),
  );

  async function exportSettings() {
    if (
      !bot?.spaceId ||
      bot.id !== botId ||
      pending ||
      choosingPhoto.current ||
      saving.current ||
      exportRequest.current ||
      !settingsCurrent()
    )
      return;
    const request = Symbol();
    const current = () => exportRequest.current === request && settingsCurrent();
    exportRequest.current = request;
    setExporting(true);
    try {
      const result = await settingsRpc<unknown>("export/botSettings", { botId });
      if (!current()) return;
      const saved = BotSettingsExportSchema.parse(result);
      const name = saved.bot.name.trim().toLowerCase().replace(/\s+/g, "-");
      const mimeType = "application/json";
      await shareDocument(
        artifactShareFileName(`${name}-export`, mimeType),
        JSON.stringify(saved, null, 2),
        mimeType,
        current,
      );
    } catch {
      if (current()) Alert.alert(t("Could not export settings"));
    } finally {
      if (exportRequest.current === request) {
        exportRequest.current = null;
        setExporting(false);
      }
    }
  }

  async function save(confirmed = false) {
    if (
      !botId ||
      !bot ||
      bot.id !== botId ||
      exportRequest.current ||
      pending ||
      choosingPhoto.current ||
      saving.current ||
      !settingsCurrent()
    )
      return;
    if (!instructionsConflict && instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
      setError(
        t("Instructions must be at most {count} characters", {
          count: BOT_INSTRUCTIONS_MAX_LENGTH,
        }),
      );
      return;
    }
    const lifetime = botLifetime.current;
    const current = () => lifetime === botLifetime.current && settingsCurrent();
    const refreshAccess = async (reviewProfile: boolean) => {
      accessUnknown.current = true;
      const latest = await settingsRpc<BotSettingsRecord>("bots/get", { botId }).catch(() => null);
      if (!current() || latest?.id !== botId) return;
      accessUnknown.current = false;
      if (reviewProfile) loadSettings(latest);
      else
        setBot((previous) =>
          previous?.id === botId ? { ...previous, chatAccess: latest.chatAccess } : previous,
        );
    };
    if (accessUnknown.current) {
      setPending(true);
      await refreshAccess(false);
      if (current()) {
        setPending(false);
        setError(t("Bot settings changed. Review them again."));
      }
      return;
    }
    const access = bot.chatAccess;
    const changing =
      access?.kind === "creator" &&
      !access.managed &&
      access.shared !== shared &&
      (!shared || !instructionsConflict);
    const profile = normalizeCreateBotProfile({ name, title, description, instructions });
    if (changing && !confirmed) {
      Alert.alert(
        shared
          ? restricted
            ? t("Share with the Space owner?")
            : t("Share with Space members?")
          : t("Turn off team access?"),
        shared
          ? [
              profile.name,
              profile.title,
              profile.description,
              role ? `${t("Role")} · ${botRoleLabels(t)[role] ?? role}` : null,
              `${t("Instructions")}\n${instructions}`,
              t(
                "Each member gets a private chat, files and memory. Only you and the Space owner can edit the team bot. Your connections and computer stay private.",
              ),
            ]
              .filter(Boolean)
              .join("\n\n")
          : t("Members lose access. Their private chats are kept."),
        [
          { text: t("Cancel"), style: "cancel" },
          {
            text: shared ? t("Share bot") : t("Turn off"),
            onPress: () => {
              if (current()) void save(true);
            },
          },
        ],
      );
      return;
    }
    saving.current = true;
    let profileSaved = false;
    setPending(true);
    setError(null);
    const changeAccess = async (write: () => Promise<unknown>) => {
      try {
        await write();
      } catch (err) {
        // Even a lost response may have changed the audience. Preserve any private draft.
        if (current())
          await refreshAccess(
            shared && err instanceof Error && "code" in err && err.code === "CONFLICT",
          );
        throw err;
      }
    };
    try {
      const selected = selectedModel;
      const input: {
        botId: string;
        name?: string;
        title?: string;
        description?: string;
        role?: BotRole;
        instructions?: string;
        expectedInstructions?: string;
        requirePrivate?: true;
        color?: string;
        modelProvider?: string | null;
        modelId?: string | null;
        modelCredentialId?: string | null;
        expectedRevision?: number;
        thinkingLevel?: ThinkingLevel | null;
        autoSpeak?: boolean;
        autoSpeakInherited?: true;
        expectedReadAloudRevision?: number;
        voiceId?: string | null;
      } = { botId };
      if (profile.name !== bot.name) input.name = profile.name;
      if (profile.title !== bot.title) input.title = profile.title;
      if (profile.description !== (bot.description ?? "")) {
        input.description = profile.description;
      }
      if (!instructionsConflict && instructions !== (bot.instructions ?? "")) {
        input.instructions = instructions;
        input.expectedInstructions = bot.instructions ?? "";
      }
      if (role && role !== bot.role) input.role = role;
      if (color !== bot.color) input.color = color;
      if (
        (!shared || access?.kind !== "creator" || !access.shared) &&
        BOT_CHAT_PROFILE_FIELDS.some((field) => field in input)
      )
        input.requirePrivate = true;
      const modelChanged =
        (selected?.provider ?? null) !== (bot.modelProvider ?? null) ||
        (selected?.modelId ?? null) !== (bot.modelId ?? null) ||
        (selected?.modelCredentialId ?? null) !== (bot.modelCredentialId ?? null);
      const thinkingChanged = (thinkingLevel || null) !== (bot.thinkingLevel ?? null);
      if (modelChanged || thinkingChanged) {
        input.modelProvider = selected?.provider ?? null;
        input.modelId = selected?.modelId ?? null;
        input.modelCredentialId = selected?.modelCredentialId ?? null;
        input.expectedRevision = selected ? modelRevision : undefined;
      }
      if (modelMetaReady && (modelChanged || thinkingChanged)) {
        input.thinkingLevel = thinkingOptions.length
          ? ((thinkingLevel || null) as ThinkingLevel | null)
          : null;
      }
      if (autoSpeak !== (bot.autoSpeakInherited ? null : bot.autoSpeak)) {
        if (autoSpeak === null) input.autoSpeakInherited = true;
        else input.autoSpeak = autoSpeak;
        input.expectedReadAloudRevision = bot.readAloudRevision;
      }
      if (deviceVoiceEnabled === false && hostedVoiceId !== (bot.voiceId ?? "")) {
        input.voiceId = hostedVoiceId || null;
      }
      // A draft intended to be private must never be saved while the bot is shared.
      if (changing && !shared) {
        await changeAccess(() =>
          settingsRpc("bots/setTeamAccess", { botId, shared, revision: access.revision }),
        );
        if (!current()) return;
        setBot({ ...bot, chatAccess: { ...access, shared: false } });
      }
      if (computerMode !== bot.computerMode) {
        await settingsRpc(
          "bots/setComputer",
          { botId, mode: computerMode },
          { timeoutMs: COMPUTER_LIFECYCLE_TIMEOUT_MS },
        );
        if (!current()) return;
        setBot((accepted) =>
          current() && accepted?.id === botId ? { ...accepted, computerMode } : accepted,
        );
      }
      // Use key presence so clearing title/description to "" still persists.
      let saved = bot;
      if (Object.keys(input).length > 1) {
        saved = await settingsRpc<BotSettingsRecord>("bots/update", input);
        if (!current()) return;
        profileSaved = saved?.id === botId;
        if (profileSaved) {
          setRoleDraft(undefined);
          setBot(instructionsConflict ? { ...saved, instructions: bot.instructions } : saved);
        }
      }
      if (changing && shared && current()) {
        // The update response can already include another device's edits.
        const reviewed = { ...profile, color, role };
        if (
          saved?.id !== botId ||
          saved.chatAccess?.kind !== "creator" ||
          saved.chatAccess.shared ||
          BOT_CHAT_PROFILE_FIELDS.some((field) => saved[field] !== reviewed[field])
        ) {
          if (saved?.id === botId) loadSettings(saved);
          throw new Error(t("Bot settings changed. Review them again."));
        }
        if (saved.spaceId && saved.chatAccess.managed === false) {
          const target = { spaceId: saved.spaceId, botId };
          const state = await settingsRpc<BotAudience>("bots/audience", target);
          if (!current()) return;
          if (
            state.audience !== "personal" ||
            BOT_CHAT_PROFILE_FIELDS.some((field) => state.profile[field] !== reviewed[field])
          ) {
            await refreshAccess(true);
            throw new Error(t("Bot settings changed. Review them again."));
          }
          await changeAccess(() =>
            settingsRpc("bots/changeAudience", {
              ...target,
              change: { kind: "audience", audience: restricted ? "selected" : "everyone" },
              revision: state.revision,
            }),
          );
        } else {
          const { revision } = saved.chatAccess;
          await changeAccess(() => settingsRpc("bots/setTeamAccess", { botId, shared, revision }));
        }
      }
      // A successful partial save must leave the unresolved rule draft available.
      if (current() && !instructionsConflict) router.back();
    } catch (err) {
      if (!current()) return;
      if (!profileSaved && color !== bot.color) setColor(bot.color);
      setError(
        isReadAloudConflict(err)
          ? t("Settings changed elsewhere.")
          : errorText(err, t("Could not save bot")),
      );
      if (isBotInstructionsConflict(err)) {
        setInstructionsConflict(true);
        await refreshAccess(false);
      }
      if (isReadAloudConflict(err)) {
        const latest = await settingsRpc<BotSettingsRecord>("bots/get", { botId }).catch(
          () => null,
        );
        if (current() && latest?.id === botId) {
          setBot((baseline) =>
            baseline?.id === botId
              ? {
                  ...baseline,
                  autoSpeak: latest.autoSpeak,
                  autoSpeakInherited: latest.autoSpeakInherited,
                  readAloudRevision: latest.readAloudRevision,
                }
              : baseline,
          );
          setAutoSpeak(latest.autoSpeakInherited ? null : latest.autoSpeak);
        }
      }
    } finally {
      saving.current = false;
      if (current()) setPending(false);
    }
  }

  const voiceValue = (
    <Text
      numberOfLines={1}
      style={[styles.rowValue, { color: voiceError ? tokens.destructive : tokens.foreground }]}
    >
      {voiceError ?? currentVoiceLabel}
    </Text>
  );
  const voiceRow = (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: tokens.mutedForeground }]}>{t("Device voice")}</Text>
      {!voiceError && voices.length > 1 ? (
        <MenuPickerMenu
          choices={voices.map((voice) => ({
            key: voice.identifier,
            label: voiceLabel(voice),
          }))}
          label={t("Device voice")}
          onChange={(key) => {
            const voice = voices.find((candidate) => candidate.identifier === key);
            if (voice) void chooseVoice(voice);
          }}
          value={voiceId ?? ""}
        >
          <View
            accessibilityLabel={t("Device voice")}
            accessibilityRole="button"
            accessibilityValue={{ text: currentVoiceLabel }}
            accessible
            style={styles.voiceTrigger}
          >
            {voiceValue}
            <NativeSymbol
              android="chevron-expand"
              color={native.tertiaryLabel}
              ios="chevron.up.chevron.down"
              size={13}
            />
          </View>
        </MenuPickerMenu>
      ) : (
        voiceValue
      )}
    </View>
  );

  const avatarChanged = !!bot && color !== bot.color;
  const saveDisabled = !name.trim() || pending || pickingPhoto || exporting || !bot;
  const exportLabel = exporting ? t("Exporting…") : t("Export saved settings");
  const saveLabel = pending
    ? t("Saving…")
    : instructionsConflict
      ? t("Save other settings")
      : t("Save");

  return (
    <>
      <Stack.Screen
        options={{
          ...glassHeaderOptions(t("Chat settings")),
          ...((avatarChanged || role !== bot?.role) && !instructionsConflict
            ? trailingHeaderOptions(saveLabel, () => void save(), saveDisabled)
            : { headerRight: undefined, unstable_headerRightItems: undefined }),
        }}
      />
      <ScrollView
        style={{ flex: 1, backgroundColor: tokens.background }}
        contentContainerStyle={{ padding: 24 }}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {bot ? (
          <View style={{ alignItems: "center", marginBottom: 16, gap: 6 }}>
            <BotAvatar color={color} identity={bot.id} size={72} status={bot.status} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
              <NativeActionButton
                label={t("Choose photo")}
                prominence="plain"
                icon={{ ios: "photo", android: "image-outline" }}
                disabled={pending || pickingPhoto}
                busy={pickingPhoto}
                onPress={() => void choosePhoto()}
              />
              {avatarChanged ? (
                <NativeActionButton
                  label={t("Undo")}
                  style={{ alignSelf: "center" }}
                  prominence="quiet"
                  disabled={pending || pickingPhoto}
                  onPress={() => changeAvatar(bot.color)}
                />
              ) : null}
            </View>
            {photoError ? (
              <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
                {t("Could not open image")}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t("Name")}</Text>
        <TextInput
          value={name}
          maxLength={BOT_NAME_MAX_LENGTH}
          onChangeText={setName}
          placeholder={t("Name this bot")}
          placeholderTextColor={tokens.mutedForeground}
          style={{
            marginTop: 8,
            backgroundColor: native.fill,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
          }}
        />
        <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
          {t("Title")}
        </Text>
        <TextInput
          value={title}
          maxLength={BOT_TITLE_MAX_LENGTH}
          onChangeText={setTitle}
          placeholder={t("Describe what this bot does")}
          placeholderTextColor={tokens.mutedForeground}
          style={{
            marginTop: 8,
            backgroundColor: native.fill,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
          }}
        />
        <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
          {t("Description")}
        </Text>
        <TextInput
          value={description}
          maxLength={BOT_DESCRIPTION_MAX_LENGTH}
          onChangeText={setDescription}
          placeholder={t("What this bot is for")}
          placeholderTextColor={tokens.mutedForeground}
          multiline
          style={{
            marginTop: 8,
            backgroundColor: native.fill,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
            minHeight: 120,
            textAlignVertical: "top",
          }}
        />
        <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
          {t("Instructions")}
        </Text>
        <TextInput
          accessibilityLabel={t("Instructions")}
          value={instructions}
          onChangeText={setInstructions}
          placeholderTextColor={tokens.mutedForeground}
          multiline
          style={{
            marginTop: 8,
            backgroundColor: native.fill,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
            minHeight: 120,
            textAlignVertical: "top",
          }}
        />
        <BotAvatarFields
          color={color}
          setColor={changeAvatar}
          pending={pending || pickingPhoto}
          botId={bot?.id}
        />
        <ComputerModePicker
          value={computerMode}
          onChange={(mode) => {
            setComputerMode(mode);
            if (mode === "team" && restricted) {
              setShared(false);
              setRestricted(false);
            }
          }}
        />
        {bot?.spaceId &&
          bot.id === botId &&
          (!bot.chatAccess || (bot.chatAccess.kind === "creator" && !bot.chatAccess.shared)) &&
          !shared &&
          !managedTeam && (
            <PrivateRemindersSection botId={botId} rpc={settingsRpc} disabled={pending} />
          )}
        <View style={[styles.row, { marginTop: 20 }]}>
          <Text style={[styles.rowLabel, { color: tokens.mutedForeground }]}>
            {t("Read replies aloud")}
          </Text>
          <NativeSwitch
            accessibilityLabel={t("Read replies aloud")}
            onValueChange={setAutoSpeak}
            value={autoSpeak ?? effectiveReadAloud?.enabled ?? false}
            disabled={pending || (autoSpeak === null && !effectiveReadAloud)}
          />
        </View>
        {bot?.readAloudRevision !== undefined ? (
          <View style={styles.row}>
            {wantsSpaceDefault && !bot.autoSpeakInherited ? (
              <NativeActionButton
                label={t("Cancel")}
                prominence="plain"
                disabled={pending}
                onPress={() => setAutoSpeak(bot.autoSpeak)}
              />
            ) : null}
            {readAloudLoadError && autoSpeak === null ? (
              <NativeActionButton
                label={t("Reload")}
                prominence="plain"
                disabled={pending}
                onPress={() => setReadAloudLoadRevision((revision) => revision + 1)}
              />
            ) : autoSpeak === null ? (
              <Text style={[styles.rowLabel, { color: tokens.mutedForeground }]}>
                {effectiveReadAloud?.source === "account"
                  ? t("My default")
                  : effectiveReadAloud?.source === "system"
                    ? t("System default")
                    : effectiveReadAloud?.source === "space"
                      ? t("This Space")
                      : t("Space default")}
              </Text>
            ) : (
              <>
                <Text style={[styles.rowLabel, { color: tokens.mutedForeground }]}>
                  {t("This Bot")}
                </Text>
                <NativeActionButton
                  label={t("Use Space default")}
                  prominence="plain"
                  disabled={pending}
                  onPress={() => setAutoSpeak(null)}
                />
              </>
            )}
          </View>
        ) : null}
        {deviceVoiceEnabled ? (
          voiceError ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Device voice")}
              accessibilityValue={{ text: voiceError }}
              onPress={() => void retryDeviceVoices()}
            >
              {voiceRow}
            </Pressable>
          ) : (
            voiceRow
          )
        ) : deviceVoiceEnabled === false && (hostedVoices.length || bot?.voiceId) ? (
          <MenuPicker
            label={t("Voice")}
            value={hostedVoiceId}
            choices={[
              { key: "", label: t("Use Space default") },
              ...(hostedVoiceId && !hostedVoices.some(({ id }) => id === hostedVoiceId)
                ? [{ key: hostedVoiceId, label: hostedVoiceId }]
                : []),
              ...hostedVoices.map(({ id, label }) => ({ key: id, label })),
            ]}
            onChange={(id) => {
              if (!pending) setHostedVoiceId(id);
            }}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Advanced")}
          accessibilityState={{ expanded: advancedOpen }}
          onPress={toggleAdvanced}
          style={{
            marginTop: 20,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t("Advanced")}</Text>
          <Chevron expanded={advancedOpen} />
        </Pressable>
        {advancedOpen ? (
          <View>
            <View style={[styles.advancedCard, { backgroundColor: native.fill }]}>
              <ModelPicker
                models={[
                  { id: "", label: spaceDefaultLabel, fixed: true },
                  ...catalogPickerItems(connectedOptions, catalog),
                ]}
                displayValue={
                  selectedModelKey &&
                  !connectedOptions.some((option) => option.key === selectedModelKey)
                    ? (selectedModel?.modelId ?? selectedModelKey)
                    : undefined
                }
                label={t("Model")}
                onChange={selectModel}
                value={selectedModelKey}
              />
              {thinkingOptions.length ? (
                <MenuPicker
                  fullWidth
                  choices={thinkingChoices}
                  divider
                  label={t("Thinking")}
                  onChange={(value) => {
                    if (modelRevision === undefined)
                      setModelRevision(effectiveCredential?.connectionRevision);
                    setThinkingLevel(value);
                  }}
                  value={thinkingLevel}
                />
              ) : null}
              {role && !managedTeam ? (
                <BotRolePicker
                  divider
                  disabled={pending}
                  value={role}
                  onChange={(next) => setRoleDraft(next === bot?.role ? undefined : next)}
                />
              ) : null}
            </View>
            {bot && (skills.length > 0 || bot.skillIds != null) ? (
              <View style={[styles.advancedCard, { backgroundColor: native.fill }]}>
                <View style={styles.row}>
                  <Text style={[styles.rowLabel, { color: tokens.foreground }]}>
                    {t("Use all shared skills")}
                  </Text>
                  <NativeSwitch
                    accessibilityLabel={t("Use all shared skills")}
                    value={bot.skillIds == null}
                    disabled={pending}
                    onValueChange={(all) => void changeSkills(all ? null : [])}
                  />
                </View>
                {bot.skillIds != null &&
                  skills.map((entry) => (
                    <View key={entry.id} style={styles.row}>
                      <Text style={[styles.rowLabel, { color: tokens.foreground }]}>
                        {entry.name}
                      </Text>
                      <NativeSwitch
                        accessibilityLabel={entry.name}
                        value={bot.skillIds?.includes(entry.id) ?? false}
                        disabled={pending}
                        onValueChange={(value) =>
                          void changeSkills(toggleBotSkill(bot.skillIds ?? [], entry.id, value))
                        }
                      />
                    </View>
                  ))}
              </View>
            ) : null}
            {bot?.spaceId && bot.id === botId ? (
              <View style={[styles.advancedCard, { backgroundColor: native.fill }]}>
                <SettingsRow
                  accessibilityRole="button"
                  title={t("Built-in tools")}
                  chevron="right"
                  disabled={pending}
                  onPress={() =>
                    router.push({ pathname: "/bot-tools", params: { spaceId: bot.spaceId, botId } })
                  }
                />
                <View style={styles.advancedDivider} />
                <SettingsRow
                  accessibilityRole="button"
                  title={t("Credentials")}
                  chevron="right"
                  disabled={pending}
                  onPress={() =>
                    router.push({
                      pathname: "/space-credentials",
                      params: { spaceId: bot.spaceId, botId },
                    })
                  }
                />
                <View style={styles.advancedDivider} />
                <SettingsRow
                  accessibilityRole="button"
                  title={exportLabel}
                  accessibilityLabel={exportLabel}
                  disabled={pending || pickingPhoto || exporting}
                  trailing={
                    <NativeSymbol
                      ios="square.and.arrow.up"
                      android="download-outline"
                      color={native.secondaryLabel}
                    />
                  }
                  onPress={() => void exportSettings()}
                />
              </View>
            ) : null}
            {credentials.some((credential) => credential.botModelIds === null) || modelMetaError ? (
              <NativeActionButton
                label={t("Retry")}
                prominence="plain"
                onPress={() => setModelLoadAttempt((count) => count + 1)}
              />
            ) : null}
            {modelMetaError ? (
              <Text style={{ color: tokens.mutedForeground, marginTop: 12, fontSize: 13 }}>
                {modelMetaError}
              </Text>
            ) : null}
          </View>
        ) : null}
        {error ? <Text style={{ color: tokens.destructive, marginTop: 16 }}>{error}</Text> : null}
        {bot?.chatAccess?.kind === "creator" && bot.chatAccess.shared && bot.spaceId ? (
          <TeamMemorySection key={bot.id} botId={bot.id} spaceId={bot.spaceId} privateChat />
        ) : null}
        {managedTeam && bot.spaceId ? (
          <TeamAccessSection key={bot.id} spaceId={bot.spaceId} botId={bot.id} />
        ) : bot?.chatAccess?.kind === "creator" ? (
          <MenuPicker
            label={t("Who can use")}
            value={shared ? (restricted ? "selected" : "team") : "private"}
            choices={[
              { key: "private", label: t("Only me") },
              { key: "team", label: t("Everyone in Space") },
              ...(computerMode === "dedicated" && bot.chatAccess.managed === false
                ? [{ key: "selected", label: t("Selected people") }]
                : []),
            ]}
            onChange={(key) => {
              if (!pending) {
                setShared(key !== "private");
                setRestricted(key === "selected");
              }
            }}
          />
        ) : null}
        <NativeActionButton
          disabled={saveDisabled}
          label={saveLabel}
          onPress={() => void save()}
          style={{ marginTop: 24 }}
        />
        {bot ? (
          <Suspense fallback={null}>
            <NativeDeploymentTransferTools botId={bot.id} />
          </Suspense>
        ) : null}
        {bot ? (
          <NativeActionButton
            label={t("Bot package")}
            prominence="secondary"
            onPress={() => setPackageOpen(!packageOpen)}
            style={{ marginTop: 16 }}
          />
        ) : null}
        {packageOpen && bot ? (
          <Suspense fallback={<Text>{t("Loading…")}</Text>}>
            <NativeBotPackageTools botId={bot.id} />
          </Suspense>
        ) : null}
      </ScrollView>
    </>
  );
}

function catalogLabel(
  catalog: MobileModel[],
  provider: string | null | undefined,
  modelId: string,
) {
  if (!provider) return undefined;
  return catalog.find((entry) => entry.provider === provider && entry.id === modelId)?.label;
}

const styles = StyleSheet.create({
  advancedCard: { marginTop: 8, borderRadius: 14, overflow: "hidden" },
  advancedDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: native.separator,
    marginStart: 16,
  },
  row: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  rowLabel: { fontSize: 14, flex: 1 },
  voiceTrigger: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  rowValue: { fontSize: 14, flexShrink: 1, textAlign: "right" },
});
