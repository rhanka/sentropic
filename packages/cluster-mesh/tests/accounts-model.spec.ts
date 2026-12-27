// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { hashOntologyProfile, normalizeOntologyProfile, parseOntologyProfile, validateOntologyProfile } from '@sentropic/engram';
import { describe, expect, it } from 'vitest';
import { createTables, STEPS } from '../src/accounts/tables.js';

// The relations are written once in the language of engram and once in SQL: this fails when one moves without the other.
interface Attribute { name: string; nullable: boolean; type: { kind?: string; enumRef?: string } }
interface Shape { key: string[]; attributes: Attribute[]; references?: { fields: string[]; targetFields: string[] }[]; endpoints?: Record<'source' | 'target', { fields: string[]; targetFields: string[] }> }
const written = readFileSync(new URL('../src/accounts/families.yaml', import.meta.url), 'utf8');
const model = normalizeOntologyProfile(parseOntologyProfile(written)) as unknown as { node_types: { Person: Shape }; relation_types: { mayPlayWith: Shape; withdrawn: Shape } };
const base = new DatabaseSync(':memory:'); createTables(base);
const rows = <T>(sql: string): T[] => base.prepare(sql).all() as T[];
const snake = (name: string): string => name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
const sqlType = ({ kind }: Attribute['type']): string => (kind === 'timestamptz' || kind === 'int' ? 'INTEGER' : 'TEXT');

describe('accounts: the relations in the language of engram', () => {
  it('should be a profile that engram accepts, and refuse a wrong end', () => {
    expect(validateOntologyProfile(parseOntologyProfile(written))).toEqual([]);
    expect(hashOntologyProfile(parseOntologyProfile(written))).toMatch(/[0-9a-f]{64}/u);
    expect(validateOntologyProfile(parseOntologyProfile(written.replace('source: { fields: [a], targetFields: [id] }', 'source: { fields: [a], targetFields: [nickname] }')))).not.toEqual([]);
  });

  it.each([['person', model.node_types.Person], ['may_play_with', model.relation_types.mayPlayWith], ['withdrawn', model.relation_types.withdrawn]] as const)('should have the columns of the table %s, no more and no less', (table, { attributes, key }) => {
    const columns = rows<{ name: string; type: string; notnull: number; pk: number }>(`pragma table_info(${table})`).map(({ name, type, notnull, pk }) => [name, type, notnull === 0, pk > 0]);
    expect(columns).toEqual(attributes.map(({ name, type, nullable }) => [snake(name), sqlType(type), nullable, key.includes(name)]));
  });

  it('should have the links of the tables', () => {
    const links = (table: string) => rows<{ from: string; table: string; to: string; on_delete: string }>(`pragma foreign_key_list(${table})`).map(({ from, table: to, to: column, on_delete: end }) => [from, to, column, end]).sort();
    expect(links('person')).toEqual(model.node_types.Person.references!.map(({ fields, targetFields }) => [...fields, 'person', ...targetFields, 'CASCADE']));
    for (const [table, { endpoints }] of [['may_play_with', model.relation_types.mayPlayWith], ['withdrawn', model.relation_types.withdrawn]] as const) expect(links(table)).toEqual([endpoints!.source, endpoints!.target].map(({ fields, targetFields }) => [...fields, 'person', ...targetFields, 'CASCADE']));
  });

  it('should refuse what the relations do not allow, even from a rule that is wrong', () => {
    const add = (sql: string) => () => { base.exec(sql); };
    const person = "insert into person (wishes, id, kind, guardian, nickname, declared_at, sign_in, number) values ('[]',"; const line = 'insert into may_play_with (id, a, b, yes_a, yes_b, back, until) values';
    base.exec(`${person} 'a', 'adult', null, null, null, 'sign-in-a', '1'); ${person} 'b', 'child', 'a', '[0,0]', 0, null, null)`); base.exec(`${line} ('1', 'a', 'b', 0, 0, null, null)`);
    for (const wrong of [
      "'c', 'child', null, '[0,0]', 0, null, null", "'c', 'child', 'c', '[0,0]', 0, null, null", "'c', 'child', 'nobody', '[0,0]', 0, null, null", "'c', 'child', 'a', null, 0, null, null", "'c', 'child', 'a', '[0,0]', null, null, null",
      "'c', 'child', 'a', '[0,0]', 0, 'sign-in-c', null", "'c', 'child', 'a', '[0,0]', 0, null, '2'", "'c', 'robot', 'a', '[0,0]', 0, null, null",
      "'c', 'adult', 'a', null, null, 'sign-in-c', '2'", "'c', 'adult', null, null, null, null, '2'", "'c', 'adult', null, null, null, 'sign-in-c', null", "'c', 'adult', null, null, null, 'sign-in-a', '2'", "'c', 'adult', null, null, null, 'sign-in-c', '1'",
    ]) expect(add(`${person} ${wrong})`), wrong).toThrow();
    for (const wrong of ["'2', 'a', 'b', 0, 0, null, null", "'2', 'b', 'a', 0, 0, null, null", "'2', 'a', 'nobody', 0, 0, null, null"]) expect(add(`${line} (${wrong})`), wrong).toThrow();
    base.exec('delete from may_play_with');
    for (const wrong of ["'2', 'a', 'b', 0, null, null, null", "'2', 'a', 'b', 0, null, 42, null", "'2', 'a', 'b', 0, 0, 42, 9"]) expect(add(`${line} (${wrong})`), wrong).toThrow(); // an exchange has its digits and its end, an agreement has neither
    base.exec(`${line} ('2', 'a', 'b', 0, null, 42, 9)`); base.exec("insert into withdrawn values ('a', 'b')");
    for (const wrong of ["'a', 'b'", "'b', 'a'", "'a', 'nobody'"]) expect(add(`insert into withdrawn values (${wrong})`), wrong).toThrow();
  });

  it('should keep the version of the tables in the base, change nothing twice, and refuse a base that a later version has written', () => {
    const version = (one: DatabaseSync): unknown => one.prepare('pragma user_version').get(); const own = new DatabaseSync(':memory:');
    createTables(own); createTables(own); expect(version(own)).toEqual({ user_version: 6 });
    own.exec('pragma user_version = 7'); expect(() => { createTables(own); }).toThrow('later version');
    const half = new DatabaseSync(':memory:'); half.exec('create table session (id text)'); expect(() => { createTables(half); }).toThrow(); // one part of the step fails
    expect([version(half), half.prepare('select name from sqlite_schema').all()]).toEqual([{ user_version: 0 }, [{ name: 'session' }]]);
  });

  it.each([1, 2, 3])('should give a base of version %i the very tables of a new one, so no earlier step has changed', (version) => {
    const tables = (one: DatabaseSync): unknown => [one.prepare('pragma user_version').get(), one.prepare('select name, sql from sqlite_schema order by name').all()]; const old = new DatabaseSync(':memory:');
    for (let step = 1; step <= version; step += 1) old.exec(readFileSync(new URL(`./fixtures/accounts/step-${step}.sql`, import.meta.url), 'utf8'));
    expect(old.prepare('pragma user_version').get()).toEqual({ user_version: version }); createTables(old); expect(tables(old)).toEqual(tables(base));
  });

  it('should take a full base from version 3 to 4 with the same rows, and then be refused by an archive that knows three steps', () => {
    const archive = (one: DatabaseSync): void => { createTables(one, STEPS.slice(0, 3)); }; const old = new DatabaseSync(':memory:'); archive(old);
    old.exec(`insert into person (id, kind, nickname, guardian, declared_at, wishes, sign_in, number, code) values
      ('a', 'adult', '[1,7]', null, 5, '[]', 'sign-in-a', '111111111', 'salt.hash'), ('b', 'adult', '[5,6]', null, 6, '[[9,9]]', 'sign-in-b', '222222222', 'salt.hash'), ('c', 'child', '[0,10]', 'a', 7, '[]', null, null, null);
      insert into may_play_with values ('yes', 'a', 'c', 7, 7, null, null), ('half', 'b', 'c', 8, null, 42, 9); insert into session values ('phone', 'a', 99), ('tablet', 'c', 99); insert into withdrawn values ('a', 'b'); insert into erased values ('d')`);
    const found = (): unknown => [old.prepare('pragma user_version').get(), ...['sqlite_schema', 'person', 'may_play_with', 'session', 'withdrawn', 'erased'].map((table) => old.prepare(`select * from ${table}`).all())];
    const [version, ...all] = found() as [unknown, ...unknown[][]]; expect([version, all.slice(1).map((rows) => rows.length)]).toEqual([{ user_version: 3 }, [3, 2, 2, 1, 1]]);
    createTables(old, STEPS.slice(0, 4)); expect(found()).toEqual([{ user_version: 4 }, ...all]); expect(() => { archive(old); }).toThrow('later version');
  });

  it('should migrate v4 children without grants and remove old automatic play consent', () => {
    const old = new DatabaseSync(':memory:');
    createTables(old, STEPS.slice(0, 4));
    old.exec(`insert into person (id, kind, nickname, guardian, declared_at, wishes, sign_in, number) values
      ('a', 'adult', '[1,7]', null, 5, '[]', 'sign-in-a', '111111111'),
      ('b', 'adult', '[5,6]', null, 6, '[]', 'sign-in-b', '222222222'),
      ('c', 'child', '[0,10]', 'a', 7, '[]', null, null);
      insert into may_play_with values ('family', 'a', 'c', 7, 7, null, null), ('explicit', 'b', 'c', 8, 9, null, null);
      insert into withdrawn values ('a', 'c')`);
    createTables(old);
    expect(old.prepare('select * from child_rights').all()).toEqual([
      { child: 'c', revision: 1, suspended: 0 },
    ]);
    expect(old.prepare('select * from child_grant').all()).toEqual([]);
    expect(old.prepare('select * from child_notice').all()).toEqual([]);
    expect(old.prepare('select id from may_play_with').all()).toEqual([{ id: 'explicit' }]);
    expect(old.prepare('select * from withdrawn').all()).toEqual([]);
    expect(() => old.exec("insert into child_notice values ('a', 1, '1', 10)")).toThrow('FOREIGN KEY');
    old.exec("insert into child_notice values ('c', 1, '1', 10); delete from person where id = 'a'");
    expect(old.prepare('select * from child_rights').all()).toEqual([]);
    expect(old.prepare('select * from child_notice').all()).toEqual([]);
  });

  it('should migrate v5 grants and notice history into v6 and cascade both on erasure', () => {
    const old = new DatabaseSync(':memory:');
    createTables(old, STEPS.slice(0, 5));
    old.exec(`insert into person (id, kind, nickname, guardian, declared_at, wishes, sign_in, number) values
      ('a', 'adult', '[1,7]', null, 5, '[]', 'sign-in-a', '111111111'),
      ('c', 'child', '[0,10]', 'a', 7, '[]', null, null);
      update child_rights set revision = 3, scores_at = 9, stars_at = 11 where child = 'c';
      insert into child_notice values ('c', 1, 'terms', 8)`);
    createTables(old);
    expect(old.prepare('select * from child_rights').all()).toEqual([{ child: 'c', revision: 3, suspended: 0 }]);
    expect(old.prepare('select * from child_notice').all()).toEqual([{ child: 'c', revision: 1, version: 'terms', accepted_at: 8 }]);
    expect(old.prepare('select * from child_grant order by right').all()).toEqual([
      { child: 'c', right: 'scores', granted_at: 9 }, { child: 'c', right: 'stars', granted_at: 11 },
    ]);
    old.exec("delete from person where id = 'a'");
    expect(old.prepare('select * from child_grant').all()).toEqual([]);
    expect(old.prepare('select * from child_notice').all()).toEqual([]);
  });
});
