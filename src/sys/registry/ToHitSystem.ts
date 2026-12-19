import { fadeFinder } from "../../utils/finder.js";
import { SocketManager } from "../SocketManager.js"
import { UserTables } from "./UserTables.js";
import { WeaponMasteryInterface } from "./WeaponMastery.js";
import { getAncestryVsGroupMod, getVsGroupMod } from "../../utils/vsGroupMod.js";

export interface ToHitInterface {
   rangeModifiers: Record<string, number>;
   getAttackRoll(actor, weapon, attackType, options);
   getToHitResults(attacker, weapon, targetTokens, roll, attackType);
   getDiceSum(roll);
   /**
   * Get the lowest AC that can be hit by the specified roll and THAC0
   * @param {any} roll The sum of the dice rolled.
   * @param {any} rollTotal The attack roll total
   * @param {any} thac0 The attacker's effective THAC0
   * @returns {Number} The lowest AC that this roll can hit.
   */
   getLowestACHit(roll, rollTotal, thac0): number;
   getDistance(token1, token2): number;
   getRange(distance, ranges): string;
}

abstract class ToHitSystemBase implements ToHitInterface {
   rangeModifiers: Record<string, number>;
   toHitSystem: string;
   isAAC: boolean;
   masterySystem: WeaponMasteryInterface;
   acAbbr: string;
   constructor() {
      const userTablesSystem: UserTables = game.fade.registry.getSystem("userTables");
      const rangedMods = userTablesSystem.getKeyValuesJson("ranged-modifiers");
      this.rangeModifiers = rangedMods;
      this.toHitSystem = game.settings.get(game.system.id, "toHitSystem");
      this.isAAC = this.toHitSystem === "aac";
      this.masterySystem = game.fade.registry.getSystem("weaponMastery");
   }

   /**
    * Base implementation that returns Infinity, indicating no AC can be hit. Overridden by subclasses.
    * @param {any} roll The sum of the dice rolled.
    * @param {any} rollTotal The attack roll total
    * @param {any} thac0 The attacker's effective THAC0
    * @returns {Number} The lowest AC that this roll can hit.
    * @protected
    */
   // eslint-disable-next-line @typescript-eslint/no-unused-vars
   getLowestACHit(roll, rollTotal, thac0) { return Infinity; }

   /**
    * Get the attack roll formula for the specified weapon, attack type, mod and target.
    * @public
    * @param {any} weapon The weapon being used to attack with.
    * @param {any} attackType The type of attack. Values are melee, missile, breath and save.
    * @param {any} options An object containing one or more of the following:
    *    mod - A manual modifier entered by the user.
    *    target - This doesn't work when there are multiple targets.
    *    targetWeaponType - For weapon mastery system, the type of weapon the target is using (monster or handheld).
    *    attackRoll - In case the attack roll is not a straight 1d20.
    * @returns object { formula, digest }
    */
   getAttackRoll(actor, weapon, attackType, options = { mod: null, target: null, targetWeaponType: null, attackRoll: null, ammoItem: null }) {
      let formula = options.attackRoll ?? game.settings.get(game.system.id, "attackRollFormula");;
      let digest = [];
      let modifier = 0;
      const toHitSystem = game.settings.get(game.system.id, "toHitSystem");

      if (options.mod && options.mod !== 0) {
         modifier += options.mod;
         //formula = `${formula}+@mod`; 
         digest.push(game.i18n.format("FADE.Chat.rollMods.manual", { mod: options.mod }));
      }

      if (toHitSystem === "aac" && actor.system.thbonus !== 0) {
         modifier += actor.system.thbonus;
         digest.push(`${game.i18n.localize("FADE.Actor.THBonus")}: ${actor.system.thbonus}`);
      }

      if (attackType === "melee") {
         modifier += this.#getMeleeAttackRollMods(actor, weapon, digest, options.target);
      } else {
         // Missile attack
         modifier += this.#getMissileAttackRollMods(actor, weapon, digest, options.target, options?.ammoItem);
      }

      // If there is a registered weapon mastery system...
      if (this.masterySystem) {
         const wmResult = this.masterySystem.getAttackRollMod(actor, weapon, {
            target: options.target,
            targetWeaponType: options.targetWeaponType,
            attackType
         });
         if (wmResult) {
            modifier += wmResult.mod;
            digest = [...digest, ...wmResult.digest];
         }
      }

      if (modifier !== 0) {
         formula = `${formula}+${modifier}`;
      }

      return { formula, digest };
   }

   /**
    * @param {any} attacker normally the attacking token, but could also be an actor.
    * @param {any} weapon the weapon item used for the attack
    * @param {any} targetTokens an array of target tokens, if any.
    * @param {any} roll
    * @param {any} attackType
    * @returns {Promise<any>}
    */
   async getToHitResults(attacker, weapon, targetTokens, roll, attackType = "melee") {
      // It should always be a token, but need to double-check that all code has been changed.
      const attackingActor = attacker.actor ?? attacker;
      let result = null;
      this.acAbbr = this.isAAC ? game.i18n.localize("FADE.Armor.abbrAAC") : game.i18n.localize("FADE.Armor.abbr");

      const autoResolveBreath = weapon.isBreathWeapon === true;
      if (roll || autoResolveBreath) {
         await this.#recordAttackUsage(attackingActor, weapon);
      }

      if (roll) {
         const attackerWeaponType = weapon.type === "weapon" && weapon.system.weaponType ? weapon.system.weaponType : "monster";
         // Some weapons, like siege weapons with a crew, have their own thac0.
         const thac0 = weapon.system?.siege?.thac0 > 0 ? weapon.system.siege.thac0 : attackingActor.system.thac0.value;
         // Determine what the lowest AC hit is
         const hitAC = this.getLowestACHit(this.getDiceSum(roll), roll.total, thac0);
         let hitACMessage = game.i18n.localize("FADE.Chat.attackACNone");
         if (hitAC === -999) {
            hitACMessage = game.i18n.localize("FADE.Chat.attackACAny");
         } else if (hitAC !== null && hitAC !== Infinity) {
            hitACMessage = game.i18n.format("FADE.Chat.attackAC", { acAbbr: this.acAbbr, hitAC });
         }
         result = {
            hitAC,
            message: hitACMessage,
            targetResults: []
         };

         // Target results for each individual target.
         // Warning: This is not correctly handling weapon mastery-based mods to attack roll, since attack rolls assume a single target weapon type.
         for (const targetToken of targetTokens) {
            const targetActor = targetToken.actor;
            const targetResult = {
               targetuuid: targetToken.uuid,
               targetname: targetToken.name,
               targetac: this.#getNormalTargetAC(targetToken, attackType),
               success: null,
               message: null
            };

            let ac = targetActor.system.ac?.total;
            let aac = targetActor.system.ac?.totalAAC;

            // If weapon mastery system is enabled...
            if (this.masterySystem) {
               const wmResult = this.masterySystem.getDefenseACMod(attackerWeaponType, targetToken, attackType);
               if (wmResult) {
                  ac = wmResult.ac != null ? wmResult.ac : ac;
                  targetResult.targetac = wmResult.targetac != null ? wmResult.targetac : targetResult.targetac;
               }
            }

            // Ancestry / effect: +N AC vs larger-than-man-size attackers (attack-time only)
            const ancestrySystem = game.fade.registry.getSystem("ancestrySystem");
            const vsLarge = ancestrySystem?.getAcVsLargeAdjustment?.(targetActor, attackingActor);
            if (vsLarge) {
               ac -= vsLarge.acDelta;
               aac = CONFIG.FADE.ToHit.baseTHAC0 - ac;
               // targetac is only the final AC value(s) used for this attack — not a digest
               targetResult.targetac = this.#getFinalTargetAC(targetToken, attackType, ac, aac, vsLarge.acDelta);
            }

            if (hitAC !== null) { // null if rolled a natural 1
               if (ac !== null && ac !== undefined) {
                  if (this.isAAC === true ? aac <= hitAC : ac >= hitAC) {
                     targetResult.message = game.i18n.localize("FADE.Chat.attackSuccess");
                     targetResult.success = true;
                  } else {
                     targetResult.success = false;
                     targetResult.message = game.i18n.localize("FADE.Chat.attackFail");
                  }
               } else {
                  targetResult.message = game.i18n.format("FADE.Chat.attackAC", { acAbbr: this.acAbbr, hitAC });
                  targetResult.success = true;
               }
            } else {
               targetResult.success = false;
               targetResult.message = game.i18n.localize("FADE.Chat.attackFail");
            }

            // Track number of attacks against target. Do it after getting the tohit result. 
            // Send through socket because this player may not have permission to change the target actor's data.
            SocketManager.sendToGM("incAttacksAgainst", { tokenid: targetToken.id, type: attackerWeaponType });

            result.targetResults.push(targetResult);
         }
      }
      else if (autoResolveBreath) {
         // Always hits, but saving throw (use the item's save, e.g. gorgon petrify vs paralysis)
         result = {
            savingThrow: weapon.system.savingThrow,
            //message: "Saving throw required.",
            targetResults: []
         };
         for (const targetToken of targetTokens) {
            const saveLocalized = (await fadeFinder.getSavingThrow(weapon.system.savingThrow))?.name;
            const targetResult = {
               targetuuid: targetToken.uuid,
               targetname: targetToken.name,
               message: `save vs. ${saveLocalized}`
            };
            result.targetResults.push(targetResult);
         }
      }

      return result;
   }

   /**
    * Increment actor combat attacks and weapon attacks.used when an attack is resolved.
    * @param {any} attackingActor The attacking actor.
    * @param {any} weapon The weapon (or attack-capable item) used.
    * @private
    */
   async #recordAttackUsage(attackingActor, weapon) {
      await attackingActor.update({ "system.combat.attacks": attackingActor.system.combat.attacks + 1 });
      if (weapon.system.attacks !== undefined) {
         await weapon.update({ "system.attacks.used": weapon.system.attacks.used + 1 });
      }
   }

   /**
    * Extracts the sum of the dice rolled from a Roll object,
    * ignoring any constants or other terms.
    * @param {any} roll - The Roll object containing the dice and other terms.
    * @returns {number} The sum of the dice rolled.
    */
   getDiceSum(roll) {
      let sum = 0;
      for (let i = 0; i < roll.terms.length; i++) {
         for (let j = 0; j < roll.terms[i]?.results?.length; j++) {
            sum += roll.terms[i].results[j].result;
         }
      }
      return sum;
   }

   /**
    * Get the distance between two tokens, accounting for elevation differences.
    * @param {any} token1 - The first token.
    * @param {any} token2 - The second token.
    * @returns {number} The measured grid distance between the two tokens (floored).
    */
   getDistance(token1, token2): number {
      let result = 0;
      if (token1 && token2) {
         const waypoints = [token1.object.center, token2.object.center];
         result = canvas.grid.measurePath(waypoints)?.distance;
         if (token1.elevation !== token2.elevation) {
            const h_diff = token2.elevation > token1.elevation
               ? token2.elevation - token1.elevation
               : token1.elevation - token2.elevation;
            result = Math.sqrt(Math.pow(h_diff, 2) + Math.pow(result, 2));
         }
      }
      return Math.floor(result);
   }

   /**
    * Determine the range category for a given distance based on the weapon's ranges.
    * @param {number} distance - The distance between attacker and target.
    * @param {object} ranges - The weapon's range values (short, medium, long).
    * @returns {string|null} The range category ("close", "short", "medium" or "long"), or null if out of range.
    */
   getRange(distance, ranges): string {
      let result = null;
      if (distance < 6) {
         result = "close";
      } else if (distance <= ranges.short) {
         result = "short";
      } else if (distance <= ranges.medium) {
         result = "medium";
      } else if (distance <= ranges.long) {
         result = "long";
      }
      return result;
   }

   /**
     * Get the total melee attack roll modifier, including weapon, effect, ability score, target and VS Group modifiers.
     * @param {any} actor - The attacking actor.
     * @param {any} weapon - The weapon item being used.
     * @param {any[]} digest - Array to collect human-readable modifier descriptions.
     * @param {any} target - (optional) The target actor or token.
     * @returns {number} - The total melee attack roll modifier.
     * @private
     */
    #getMeleeAttackRollMods(actor, weapon, digest, target) {
       const weaponData = weapon.system;
       const targetData = target?.system;
       let result = 0;
       const systemData = actor.system;
       const targetMods = targetData?.mod.combat;
       const hasWeaponMod = weaponData.mod !== undefined && weaponData.mod !== null;
       const abilityScoreSys = game.fade.registry.getSystem("abilityScore");

       if (hasWeaponMod && weaponData.mod.toHit !== 0) {
          result += weaponData.mod.toHit;
          digest.push(game.i18n.format("FADE.Chat.rollMods.weaponMod", { mod: weaponData.mod.toHit }));
       }
       if (systemData.mod?.combat.toHit !== 0) {
          result += systemData.mod.combat.toHit;
          digest.push(game.i18n.format("FADE.Chat.rollMods.effectMod", { mod: systemData.mod.combat.toHit }));
       }
       // If the attacker has ability scores...
       if (abilityScoreSys.hasMeleeToHitMod(actor)) {
          const abilityScoreMod = abilityScoreSys.getMeleeToHitMod(actor);
          result += abilityScoreMod;
          digest.push(game.i18n.format("FADE.Chat.rollMods.abilityScoreMod", { mod: abilityScoreMod }));
       }
       if (targetMods && targetMods.selfToHit !== 0) {
          result += targetMods.selfToHit;
          digest.push(game.i18n.format("FADE.Chat.rollMods.targetMod", { mod: targetMods.selfToHit }));
       }

        if (target) {
           const vsGroupResult = getVsGroupMod(target, weapon, "toHit");
           if (vsGroupResult) {
              result += vsGroupResult.mod;
              digest.push(...vsGroupResult.digest);
           }
           const ancestryVsGroupResult = getAncestryVsGroupMod(actor, target, "toHit");
           if (ancestryVsGroupResult) {
              result += ancestryVsGroupResult.mod;
              digest.push(...ancestryVsGroupResult.digest);
           }
        }

       return result;
    }

   /**
    * Get the total missile attack roll modifier, including weapon, effect, ammo, ability score, target and VS Group modifiers.
    * @param {any} actor - The attacking actor.
    * @param {any} weapon - The weapon item being used.
    * @param {any[]} digest - Array to collect human-readable modifier descriptions.
    * @param {any} target - (optional) The target actor or token.
    * @param {any} ammoItem - (optional) The ammunition item being used, if any.
    * @returns {number} - The total missile attack roll modifier.
    * @private
    */
   #getMissileAttackRollMods(actor, weapon, digest, target, ammoItem) {
      let result = 0;
      const weaponData = weapon.system;
      const targetData = target?.system;
      const systemData = actor.system;
      const targetMods = targetData?.mod.combat;
      const hasWeaponMod = weaponData.mod !== undefined && weaponData.mod !== null;
      const ammoIsNotWeapon = ammoItem && ammoItem.id != weapon.id;
      const abilityScoreSys = game.fade.registry.getSystem("abilityScore");

      if (hasWeaponMod && weaponData.mod.toHitRanged !== 0) {
         result += weaponData.mod.toHitRanged;
         digest.push(game.i18n.format("FADE.Chat.rollMods.weaponMod", { mod: weaponData.mod.toHitRanged }));
      }
      if (systemData.mod.combat?.toHitRanged !== 0) {
         result += systemData.mod.combat.toHitRanged;
         digest.push(game.i18n.format("FADE.Chat.rollMods.effectMod", { mod: systemData.mod.combat.toHitRanged }));
      }
      // Ammo mod
      if (ammoIsNotWeapon && Math.abs(ammoItem?.system.mod?.toHitRanged) > 0) {
         result += ammoItem.system.mod.toHitRanged;
         digest.push(game.i18n.format("FADE.Chat.rollMods.ammoMod", { mod: ammoItem.system.mod.toHitRanged }));
      }
      // If thrown and attacker has ability score mod...
      if (weaponData.tags.includes("thrown") && abilityScoreSys.hasMeleeToHitMod(actor)) {
         const abilityScoreMod = abilityScoreSys.getMeleeToHitMod(actor);
         result += abilityScoreMod;
         digest.push(game.i18n.format("FADE.Chat.rollMods.abilityScoreMod", { mod: abilityScoreMod }));
      }
      // IF not thrown and attacker has ability score mod...
      else if (abilityScoreSys.hasMissileToHitMod(actor)) {
         const abilityScoreMod = abilityScoreSys.getMissileToHitMod(actor);
         result += abilityScoreMod;
         digest.push(game.i18n.format("FADE.Chat.rollMods.abilityScoreMod", { mod: abilityScoreMod }));
      }
      // Target modifiers
      if (targetMods && targetMods.selfToHitRanged !== 0) {
         result += targetMods.selfToHitRanged;
         digest.push(game.i18n.format("FADE.Chat.rollMods.targetMod", { mod: targetMods.selfToHitRanged }));
      }

        if (target) {
           // Thrown and missile device weapons
           const weaponVsGroupResult = getVsGroupMod(target, weapon, "toHit");
           if (weaponVsGroupResult) {
              result += weaponVsGroupResult.mod;
              digest.push(...weaponVsGroupResult.digest);
           }
           if (ammoIsNotWeapon) {
              // Ammunition mod
              const ammoVsGroupResult = getVsGroupMod(target, ammoItem, "toHit");
              if (ammoVsGroupResult) {
                 result += ammoVsGroupResult.mod;
                 digest.push(...ammoVsGroupResult.digest);
              }
           }
           const ancestryVsGroupResult = getAncestryVsGroupMod(actor, target, "toHit");
           if (ancestryVsGroupResult) {
              result += ancestryVsGroupResult.mod;
              digest.push(...ancestryVsGroupResult.digest);
           }
        }

      return result;
   }

   /**
     * Creates the DM's view of an attack result for the specified target.
    * Use this when not using weapon mastery rules.
    * @param {any} targetToken
    * @param {any} attackType
    * @returns
    */
   #getNormalTargetAC(targetToken, attackType) {
      return game.i18n.format("FADE.Chat.targetAC", {
         cssClass: attackType === "melee" ? `style="color:green"` : "",
         acTotal: this.isAAC ? targetToken.actor.system.ac?.totalAAC : targetToken.actor.system.ac?.total,
         targetRangedAc: targetToken.actor.system.ac?.totalRanged !== targetToken.actor.system.ac?.total
            ? game.i18n.format("FADE.Chat.targetRangedAC", {
               acTotal: this.isAAC ? targetToken.actor.system.ac?.totalRangedAAC : targetToken.actor.system.ac?.totalRanged,
               cssClass: attackType === "missile" ? `style="color:green"` : ""
            })
            : ""
      });
   }

   /**
    * Formats target AC after attack-time adjustments (e.g. acVsLarge).
    * Shows the same compact AC slot as the sheet view, using the final values for the hit check.
    * @param {any} targetToken
    * @param {any} attackType
    * @param {number} descendingAc Final descending AC used for the hit check
    * @param {number} ascendingAc Final AAC used for the hit check
    * @param {number} acBonus Positive D&D-style bonus also applied to displayed ranged AC
    */
   #getFinalTargetAC(targetToken, attackType, descendingAc, ascendingAc, acBonus) {
      const actorAc = targetToken.actor.system.ac;
      const descendingRanged = (actorAc?.totalRanged ?? descendingAc) - acBonus;
      const rangedAcTotal = this.isAAC
         ? (CONFIG.FADE.ToHit.baseTHAC0 - descendingRanged)
         : descendingRanged;
      return game.i18n.format("FADE.Chat.targetAC", {
         cssClass: attackType === "melee" ? `style="color:green"` : "",
         acTotal: this.isAAC ? ascendingAc : descendingAc,
         targetRangedAc: actorAc?.totalRanged !== actorAc?.total
            ? game.i18n.format("FADE.Chat.targetRangedAC", {
               acTotal: rangedAcTotal,
               cssClass: attackType === "missile" ? `style="color:green"` : ""
            })
            : ""
      });
   }
}

export class ToHitTHAC0 extends ToHitSystemBase {
   /**
   * Get the lowest AC that can be hit by the specified roll and THAC0
   * @param {any} roll The sum of the dice rolled.
   * @param {any} rollTotal The attack roll total
   * @param {any} thac0 The attacker"s effective THAC0
   * @returns {Number} The lowest AC that this roll can hit.
   */
   getLowestACHit(roll, rollTotal, thac0) {
      return thac0 - rollTotal;
   }
}

export class ToHitAAC extends ToHitSystemBase {
   /**
   * Get the lowest AC that can be hit by the specified roll and THAC0
   * @param {any} roll The sum of the dice rolled.
   * @param {any} rollTotal The attack roll total
   * @param {any} thac0 The attacker's effective THAC0
   * @returns {Number} The lowest AC that this roll can hit.
   */
   // eslint-disable-next-line @typescript-eslint/no-unused-vars
   getLowestACHit(roll, rollTotal, thac0) {
      return rollTotal;
   }
}

export class ToHitClassic extends ToHitSystemBase {
   /**
   * Get the lowest AC that can be hit by the specified roll and THAC0
   * @param {any} roll The sum of the dice rolled.
   * @param {any} rollTotal The attack roll total
   * @param {any} thac0 The attacker's effective THAC0
   * @returns {Number} The lowest AC that this roll can hit.
   */
   getLowestACHit(roll, rollTotal, thac0) {
      let result;
      const toHitTable = this.#getToHitTable(thac0);
      // Filter all entries that the rollTotal can hit
      const validEntries = toHitTable.filter(entry => rollTotal >= entry.toHit);
      // Find the lowest AC from valid entries
      if (roll === 1) {
         result = null;
      } else if (roll === 20) {
         result = -999;
      } else {
         result = validEntries.reduce((minEntry, currentEntry) => {
            return currentEntry.ac < minEntry.ac ? currentEntry : minEntry;
         }, { ac: Infinity }).ac;
      }
      return result;
   }

   /**
    * Build a Basic/Expert style to-hit table for the given THAC0.
    * @param {number} thac0 - The attacker's effective THAC0.
    * @returns {Array<{ac: number, toHit: number}>} - An array of entries mapping AC to the roll needed to hit it.
    * @private
    */
   // Basic/Expert style to-hit table.
   #getToHitTable(thac0) {
      const tableRow = [];
      for (let ac = -19; ac <= 19; ac++) {
         let toHit = thac0 - ac; // Calculate the roll needed to hit
         if (toHit < 2) toHit = 2; // Minimum roll of 2
         if (toHit > 20) toHit = 20; // Maximum roll of 20
         tableRow.push({ ac, toHit });
      }
      return tableRow;
   }
}

export class ToHitDarkDungeons extends ToHitSystemBase {
   /**
   * Get the lowest AC that can be hit by the specified roll and THAC0
   * @param {any} roll The sum of the dice rolled.
   * @param {any} rollTotal The attack roll total
   * @param {any} thac0 The attacker's effective THAC0
   * @returns {Number} The lowest AC that this roll can hit.
   */
   getLowestACHit(roll, rollTotal, thac0) {
      let result;
      if (roll === 1) {
         result = null; // Natural 1 always misses
      } else if (roll === 20) {
         result = -999; // Natural 20 always hits
      } else {
         const toHitTable = this.#getToHitTable(thac0);
         // Filter all entries that the rollTotal can hit
         const validEntries = toHitTable.filter(entry => rollTotal >= entry.toHit);
         // Find the lowest AC from valid entries
         result = validEntries.reduce((minEntry, currentEntry) => {
            return currentEntry.ac < minEntry.ac ? currentEntry : minEntry;
         }, { ac: Infinity }).ac;
      }
      return result;
   }

   /**
    * Build a Dark Dungeons style to-hit table for the given THAC0.
    * @param {number} thac0 - The attacker's effective THAC0.
    * @param {number} repeater - (optional) Counter used for repeating to-hit values.
    * @returns {Array<{ac: number, toHit: number}>} - An array of entries mapping AC to the roll needed to hit it.
    * @private
    */
   #getToHitTable(thac0, repeater = 0) {
      const toHitTable = [];
      repeater = Math.max(repeater, 0);
      let toHit = thac0;
      const repeatMax = 2;
      for (let ac = 0; ac <= 20; ac++) {
         if (toHit < 0) {
            if (repeater < repeatMax) {
               repeater++;
               toHitTable.push({ ac, toHit });
            } else {
               repeater = 1;
               toHit -= 1;
               toHitTable.push({ ac, toHit });
            }
         } else {
            repeater = 0;
            toHitTable.push({ ac, toHit });
            toHit -= 1;
         }
      }

      repeater = thac0 == 20 ? 1 : 0;
      toHit = thac0 == 20 ? 20 : thac0 + 1;
      // Loop through AC values from -1 down to -99
      for (let ac = -1; ac >= -99; ac--) {
         if (toHit < 0) {
            if (repeater < repeatMax) {
               repeater++;
               toHitTable.push({ ac, toHit });
            } else {
               repeater = 0;
               toHit += 1;
               toHitTable.push({ ac, toHit });
               toHit += 1;
            }
         } else {
            repeater = 0;
            toHitTable.push({ ac, toHit });
            toHit += 1;
         }
      }
      return toHitTable;
   }
}

export class ToHitHeroic extends ToHitSystemBase {
   /**
   * Get the lowest AC that can be hit by the specified roll and THAC0
   * @param {any} roll The sum of the dice rolled.
   * @param {any} rollTotal The attack roll total
   * @param {any} thac0 The attacker's effective THAC0
   * @returns {Number} The lowest AC that this roll can hit.
   */
   getLowestACHit(roll, rollTotal, thac0) {
      const toHitTable = this.#getToHitTable(thac0);
      // Filter all entries that the rollTotal can hit
      const validEntries = toHitTable.filter(entry => rollTotal >= entry.toHit);
      // Find the lowest AC from valid entries
      return validEntries.reduce((minEntry, currentEntry) => {
         return currentEntry.ac < minEntry.ac ? currentEntry : minEntry;
      }, { ac: Infinity }).ac;
   }

   /**
    * Build a Heroic style to-hit table for the given THAC0.
    * @param {number} thac0 - The attacker's effective THAC0.
    * @param {number} repeater - (optional) Counter used for repeating to-hit values.
    * @returns {Array<{ac: number, toHit: number}>} - An array of entries mapping AC to the roll needed to hit it.
    * @private
    */
   #getToHitTable(thac0, repeater = 0) {
      const toHitTable = [];
      const repeatMax = 5;
      // Loop through AC values from 0 down to 20
      repeater = Math.max(repeater, 0);
      let repeatOn = [-10, 2, 30];
      let toHit = thac0;
      for (let ac = 0; ac < 20; ac++) {
         if (repeatOn.includes(toHit)) {
            if (repeater < repeatMax) {
               repeater++;
               toHitTable.push({ ac, toHit });
            } else {
               repeater = 0;
               toHit -= 1;
               toHitTable.push({ ac, toHit });
               toHit -= 1;
            }
         } else {
            repeater = 0;
            toHitTable.push({ ac, toHit });
            toHit -= 1;
         }
      }

      repeatOn = [-10, 2, 20, 30, 40, 50, 60, 70, 80];
      repeater = thac0 == 20 ? 1 : 0;
      toHit = thac0 == 20 ? 20 : thac0 + 1;
      // Loop through AC values from -1 down to -99
      for (let ac = -1; ac >= -99; ac--) {
         if (repeatOn.includes(toHit)) {
            if (repeater < repeatMax) {
               repeater++;
               toHitTable.push({ ac, toHit });
            } else {
               repeater = 0;
               toHit += 1;
               toHitTable.push({ ac, toHit });
               toHit += 1;
            }
         } else {
            repeater = 0;
            toHitTable.push({ ac, toHit });
            toHit += 1;
         }
      }

      return toHitTable;
   }
}