// K1 registered descriptor, projection SPI and effective-change
// derivation (L3a v4.1 frozen §6). Descriptors are trusted installed code.

import { createHash } from 'node:crypto';
import {
  errResult,
  isNonEmptyString,
  okResult,
  validatePageLimits,
  type ValidationResult,
} from './contracts.js';
import { isProfileId, type ProfileId } from './profiles.js';
import { UnsupportedProfileError } from './errors.js';

export const PROJECTION_CAUSES = [
  'atomic',
  'stage',
  'staged-publication',
  'generation-publication',
  'purge',
] as const;
export type ProjectionCause = (typeof PROJECTION_CAUSES)[number];

export const isProjectionCause = (value: unknown): value is ProjectionCause =>
  typeof value === 'string' && (PROJECTION_CAUSES as readonly string[]).includes(value);

export interface ModuleDescriptor {
  readonly contractVersion: string;
  readonly contractDigest: string;
  readonly schemaVersions: readonly string[];
  readonly requiredProfiles: readonly string[];
  readonly optionalProfiles: readonly string[];
  readonly chainKinds: readonly string[];
  readonly queryNames: readonly string[];
  readonly boundaries: readonly string[];
  readonly pageLimits: { readonly maxRecords: number; readonly maxEncodedBytes: number };
}

export const validateModuleDescriptor = (descriptor: ModuleDescriptor): ValidationResult => {
  const errors: string[] = [];
  if (!isNonEmptyString(descriptor.contractVersion)) errors.push('descriptor requires a contractVersion');
  if (!isNonEmptyString(descriptor.contractDigest)) errors.push('descriptor requires a contractDigest');
  if (!Array.isArray(descriptor.schemaVersions) || descriptor.schemaVersions.length === 0) {
    errors.push('descriptor requires at least one schema version');
  }
  const required: ProfileId[] = [];
  for (const profile of descriptor.requiredProfiles) {
    if (!isProfileId(profile)) errors.push(`unknown required profile: ${profile}`);
    else required.push(profile);
  }
  for (const profile of descriptor.optionalProfiles) {
    if (!isProfileId(profile)) errors.push(`unknown optional profile: ${profile}`);
    else if (required.includes(profile)) errors.push(`profile cannot be both required and optional: ${profile}`);
  }
  if (!Array.isArray(descriptor.chainKinds) || descriptor.chainKinds.length === 0) {
    errors.push('descriptor requires at least one chain kind');
  }
  const queries = new Set<string>();
  for (const query of descriptor.queryNames) {
    if (!isNonEmptyString(query)) errors.push('query names must be non-empty');
    else if (queries.has(query)) errors.push(`duplicate query name: ${query}`);
    else queries.add(query);
  }
  if (queries.size === 0) errors.push('descriptor requires at least one query');
  const limits = validatePageLimits(descriptor.pageLimits);
  if (!limits.ok) errors.push(limits.errors.join('; '));
  return errors.length === 0 ? okResult() : errResult(...errors);
};

export interface AppliedEffect {
  readonly kind: 'record' | 'append' | 'index' | 'genesis';
  readonly key: string;
  readonly digest: string;
  readonly duplicate?: boolean;
}

export interface EffectiveChange {
  readonly kind: 'created' | 'appended' | 'index-changed';
  readonly key: string;
}

// Effective domain changes after duplicate classification (§6.4): identical
// genesis or immutable-record replay emits no new creation event, recovery
// returns existing identities, equal-digest replacement is an index change.
export const deriveEffectiveChanges = (applied: readonly AppliedEffect[]): EffectiveChange[] => {
  const changes: EffectiveChange[] = [];
  const seen = new Set<string>();
  for (const effect of applied) {
    if (effect.duplicate === true) continue;
    const identity = `${effect.kind}:${effect.key}:${effect.digest}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    if (effect.kind === 'genesis' || effect.kind === 'record') changes.push({ kind: 'created', key: effect.key });
    else if (effect.kind === 'append') changes.push({ kind: 'appended', key: effect.key });
    else changes.push({ kind: 'index-changed', key: effect.key });
  }
  return changes;
};

export interface ProjectionDelta {
  readonly cause: ProjectionCause;
  readonly records: readonly string[];
  readonly aggregates: readonly string[];
  readonly relationships: readonly string[];
  readonly barriers: readonly string[];
  readonly unitId?: string;
}

export const validateProjectionDelta = (delta: ProjectionDelta): ValidationResult => {
  if (!isProjectionCause(delta.cause)) return errResult('delta requires a known cause');
  return okResult();
};

export interface ModuleStorageHandle {
  readonly moduleId: string;
  readonly bind: (grant: unknown) => Promise<unknown>;
}

export interface ScopedModuleStorage {
  readonly moduleId: string;
  readonly profiles: readonly ProfileId[];
  readonly capability: (profile: ProfileId) => unknown;
}

export const validateCapabilityAcquisition = (
  advertised: readonly ProfileId[],
  profile: ProfileId,
): ValidationResult => {
  if (!isProfileId(profile)) return errResult('unknown profile id');
  if (!advertised.includes(profile)) return errResult(`profile not advertised: ${profile}`);
  return okResult();
};

export const acquireCapability = (advertised: readonly ProfileId[], profile: ProfileId): void => {
  const validity = validateCapabilityAcquisition(advertised, profile);
  if (!validity.ok) throw new UnsupportedProfileError(profile);
};

// K5b-1 (AMEND-L3A-2 §12.2 B): generation descriptor configuration, validation
// and deterministic digest. ModuleDescriptor above stays unchanged.
export type GenerationRecordMutability = 'immutable-canonical' | 'mutable-visibility';

export interface GenerationKeySpaceRule {
  readonly prefix: string;
  readonly mutability: GenerationRecordMutability;
  readonly observationDomain?: string;
  readonly dependentMemberships?: readonly string[];
  readonly dependentProjections?: readonly string[];
}

export interface GenerationMembershipRule {
  readonly prefix: string;
  readonly allowRemoval: boolean;
  readonly observationDomain?: string;
}

export interface GenerationProjectionRule {
  readonly prefix: string;
  readonly allowTombstone: boolean;
  readonly observationDomain?: string;
}

export interface GenerationRelationshipRule {
  readonly relationshipType: string;
  readonly mutability: GenerationRecordMutability;
  readonly observationDomain?: string;
}

export interface GenerationDescriptorConfig {
  readonly recordRules: readonly GenerationKeySpaceRule[];
  readonly membershipRules?: readonly GenerationMembershipRule[];
  readonly projectionRules?: readonly GenerationProjectionRule[];
  readonly relationshipRules?: readonly GenerationRelationshipRule[];
  readonly privateViewPrefixes: readonly string[];
  readonly observationDomains: readonly string[];
  readonly allowMutableProjectionTombstones: boolean;
}

const isMutability = (value: unknown): value is GenerationRecordMutability =>
  value === 'immutable-canonical' || value === 'mutable-visibility';

const cmpCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const canonicalJcs = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJcs(entry)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort(cmpCodeUnits);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
};

const checkUniquePrefixes = (prefixes: readonly string[], errors: string[]): void => {
  const sorted = [...prefixes].sort(cmpCodeUnits);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i]!;
      const b = sorted[j]!;
      if (a === b || b.startsWith(a) || a.startsWith(b)) {
        errors.push(`ambiguous generation key-space rule: ${a} / ${b}`);
      }
    }
  }
};

/** Configuration validation only (K5b-1). Executable input validation is K5b-2 (Rules 3.3, 6, 8.1). */
export const validateGenerationDescriptorConfig = (config: GenerationDescriptorConfig): ValidationResult => {
  const errors: string[] = [];
  if (typeof config !== 'object' || config === null) {
    return errResult('generation descriptor config must be an object');
  }
  if (!Array.isArray(config.recordRules)) errors.push('recordRules must be an array');
  if (!Array.isArray(config.privateViewPrefixes)) errors.push('privateViewPrefixes must be an array');
  if (!Array.isArray(config.observationDomains)) errors.push('observationDomains must be an array');
  if (typeof config.allowMutableProjectionTombstones !== 'boolean') {
    errors.push('allowMutableProjectionTombstones must be a boolean');
  }
  if (errors.length > 0) return errResult(...errors);

  // (2) observationDomains: non-empty, unique
  const domains = new Set<string>();
  for (const domain of config.observationDomains) {
    if (!isNonEmptyString(domain)) {
      errors.push('observation domain must be non-empty');
    } else if (domains.has(domain)) {
      errors.push(`duplicate observation domain: ${domain}`);
    } else {
      domains.add(domain);
    }
  }

  // (7) privateViewPrefixes: non-empty
  for (const prefix of config.privateViewPrefixes) {
    if (!isNonEmptyString(prefix)) errors.push('privateViewPrefixes entries must be non-empty');
  }

  // recordRules: (1), (2), (3)
  const recordPrefixes: string[] = [];
  for (const rule of config.recordRules) {
    if (!isNonEmptyString(rule?.prefix)) {
      errors.push('record rule prefix must be non-empty');
    } else {
      recordPrefixes.push(rule.prefix);
    }
    if (!isMutability(rule?.mutability)) {
      errors.push(`invalid record mutability for ${rule?.prefix ?? ''}`);
    }
    if (rule?.observationDomain !== undefined) {
      if (!isNonEmptyString(rule.observationDomain) || !domains.has(rule.observationDomain)) {
        errors.push(`undeclared observationDomain: ${String(rule.observationDomain)}`);
      }
    }
    for (const dep of rule?.dependentMemberships ?? []) {
      if (!isNonEmptyString(dep)) errors.push('dependentMemberships entries must be non-empty');
    }
    for (const dep of rule?.dependentProjections ?? []) {
      if (!isNonEmptyString(dep)) errors.push('dependentProjections entries must be non-empty');
    }
  }
  checkUniquePrefixes(recordPrefixes, errors);

  // membershipRules: (1), (2), (3)
  if (config.membershipRules !== undefined) {
    if (!Array.isArray(config.membershipRules)) {
      errors.push('membershipRules must be an array');
    } else {
      const memPrefixes: string[] = [];
      for (const rule of config.membershipRules) {
        if (!isNonEmptyString(rule?.prefix)) {
          errors.push('membership rule prefix must be non-empty');
        } else {
          memPrefixes.push(rule.prefix);
        }
        if (typeof rule?.allowRemoval !== 'boolean') {
          errors.push(`membership rule allowRemoval must be boolean for ${rule?.prefix ?? ''}`);
        }
        if (rule?.observationDomain !== undefined) {
          if (!isNonEmptyString(rule.observationDomain) || !domains.has(rule.observationDomain)) {
            errors.push(`undeclared observationDomain: ${String(rule.observationDomain)}`);
          }
        }
      }
      checkUniquePrefixes(memPrefixes, errors);
    }
  }

  // projectionRules: (1), (2), (3)
  if (config.projectionRules !== undefined) {
    if (!Array.isArray(config.projectionRules)) {
      errors.push('projectionRules must be an array');
    } else {
      const projPrefixes: string[] = [];
      for (const rule of config.projectionRules) {
        if (!isNonEmptyString(rule?.prefix)) {
          errors.push('projection rule prefix must be non-empty');
        } else {
          projPrefixes.push(rule.prefix);
        }
        if (typeof rule?.allowTombstone !== 'boolean') {
          errors.push(`projection rule allowTombstone must be boolean for ${rule?.prefix ?? ''}`);
        }
        if (rule?.observationDomain !== undefined) {
          if (!isNonEmptyString(rule.observationDomain) || !domains.has(rule.observationDomain)) {
            errors.push(`undeclared observationDomain: ${String(rule.observationDomain)}`);
          }
        }
      }
      checkUniquePrefixes(projPrefixes, errors);
    }
  }

  // relationshipRules: (1), (2), (3)
  if (config.relationshipRules !== undefined) {
    if (!Array.isArray(config.relationshipRules)) {
      errors.push('relationshipRules must be an array');
    } else {
      const relTypes = new Set<string>();
      for (const rule of config.relationshipRules) {
        if (!isNonEmptyString(rule?.relationshipType)) {
          errors.push('relationship rule type must be non-empty');
        } else if (relTypes.has(rule.relationshipType)) {
          errors.push(`ambiguous generation key-space rule: duplicate relationshipType ${rule.relationshipType}`);
        } else {
          relTypes.add(rule.relationshipType);
        }
        if (!isMutability(rule?.mutability)) {
          errors.push(`invalid relationship mutability for ${rule?.relationshipType ?? ''}`);
        }
        if (rule?.observationDomain !== undefined) {
          if (!isNonEmptyString(rule.observationDomain) || !domains.has(rule.observationDomain)) {
            errors.push(`undeclared observationDomain: ${String(rule.observationDomain)}`);
          }
        }
      }
    }
  }

  // (4) allowTombstone on a projection whose prefix is a dependentProjections prefix of an immutable-canonical record rule
  if (Array.isArray(config.projectionRules)) {
    for (const rec of config.recordRules) {
      if (rec?.mutability !== 'immutable-canonical') continue;
      for (const dep of rec.dependentProjections ?? []) {
        if (!isNonEmptyString(dep)) continue;
        for (const proj of config.projectionRules) {
          if (!isNonEmptyString(proj?.prefix) || !proj.allowTombstone) continue;
          if (dep === proj.prefix || dep.startsWith(proj.prefix) || proj.prefix.startsWith(dep)) {
            errors.push(`immutable-canonical dependent projection ${proj.prefix} cannot allowTombstone`);
          }
        }
      }
    }
  }

  // (5) allowRemoval on a membership rule whose matching record rule is immutable-canonical without observationDomain
  if (Array.isArray(config.membershipRules)) {
    for (const mem of config.membershipRules) {
      if (!isNonEmptyString(mem?.prefix) || !mem.allowRemoval || mem.observationDomain !== undefined) continue;
      const matchesImmutable = config.recordRules.some((rec) => {
        if (rec?.mutability !== 'immutable-canonical' || !isNonEmptyString(rec.prefix)) return false;
        if (mem.prefix === rec.prefix || mem.prefix.startsWith(rec.prefix) || rec.prefix.startsWith(mem.prefix)) return true;
        return (rec.dependentMemberships ?? []).some(
          (dep) => isNonEmptyString(dep) && (dep === mem.prefix || dep.startsWith(mem.prefix) || mem.prefix.startsWith(dep)),
        );
      });
      if (matchesImmutable) {
        errors.push(`membership rule ${mem.prefix} with allowRemoval on immutable-canonical record requires observationDomain`);
      }
    }
  }

  // (6) dependentMemberships / dependentProjections must match a rule when those tables are present
  if (Array.isArray(config.membershipRules)) {
    for (const rec of config.recordRules) {
      for (const dep of rec?.dependentMemberships ?? []) {
        if (!isNonEmptyString(dep)) continue;
        const matched = config.membershipRules.some(
          (mem) => isNonEmptyString(mem?.prefix) && (dep === mem.prefix || dep.startsWith(mem.prefix)),
        );
        if (!matched) errors.push(`dependent membership prefix matches no membership rule: ${dep}`);
      }
    }
  }
  if (Array.isArray(config.projectionRules)) {
    for (const rec of config.recordRules) {
      for (const dep of rec?.dependentProjections ?? []) {
        if (!isNonEmptyString(dep)) continue;
        const matched = config.projectionRules.some(
          (proj) => isNonEmptyString(proj?.prefix) && (dep === proj.prefix || dep.startsWith(proj.prefix)),
        );
        if (!matched) errors.push(`dependent projection prefix matches no projection rule: ${dep}`);
      }
    }
  }

  return errors.length === 0 ? okResult() : errResult(...errors);
};

/** hex SHA-256 of the canonical JCS of the config (arrays sorted by prefix/type). */
export const generationDescriptorDigest = (config: GenerationDescriptorConfig): string => {
  const normalized = {
    allowMutableProjectionTombstones: config.allowMutableProjectionTombstones,
    ...(config.membershipRules !== undefined
      ? {
          membershipRules: [...config.membershipRules]
            .map((rule) => ({
              allowRemoval: rule.allowRemoval,
              ...(rule.observationDomain !== undefined ? { observationDomain: rule.observationDomain } : {}),
              prefix: rule.prefix,
            }))
            .sort((a, b) => cmpCodeUnits(a.prefix, b.prefix)),
        }
      : {}),
    observationDomains: [...config.observationDomains].sort(cmpCodeUnits),
    privateViewPrefixes: [...config.privateViewPrefixes].sort(cmpCodeUnits),
    ...(config.projectionRules !== undefined
      ? {
          projectionRules: [...config.projectionRules]
            .map((rule) => ({
              allowTombstone: rule.allowTombstone,
              ...(rule.observationDomain !== undefined ? { observationDomain: rule.observationDomain } : {}),
              prefix: rule.prefix,
            }))
            .sort((a, b) => cmpCodeUnits(a.prefix, b.prefix)),
        }
      : {}),
    recordRules: [...config.recordRules]
      .map((rule) => ({
        ...(rule.dependentMemberships !== undefined ? { dependentMemberships: [...rule.dependentMemberships].sort(cmpCodeUnits) } : {}),
        ...(rule.dependentProjections !== undefined ? { dependentProjections: [...rule.dependentProjections].sort(cmpCodeUnits) } : {}),
        mutability: rule.mutability,
        ...(rule.observationDomain !== undefined ? { observationDomain: rule.observationDomain } : {}),
        prefix: rule.prefix,
      }))
      .sort((a, b) => cmpCodeUnits(a.prefix, b.prefix)),
    ...(config.relationshipRules !== undefined
      ? {
          relationshipRules: [...config.relationshipRules]
            .map((rule) => ({
              mutability: rule.mutability,
              ...(rule.observationDomain !== undefined ? { observationDomain: rule.observationDomain } : {}),
              relationshipType: rule.relationshipType,
            }))
            .sort((a, b) => cmpCodeUnits(a.relationshipType, b.relationshipType)),
        }
      : {}),
  };
  return createHash('sha256').update(canonicalJcs(normalized), 'utf8').digest('hex');
};
