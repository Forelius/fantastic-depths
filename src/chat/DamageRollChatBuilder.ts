import { DialogFactory } from "../dialog/DialogFactory.js";
import { ChatBuilder } from "./ChatBuilder.js";
import { CodeMigrate } from "../sys/migration.js";
import { DamageRollResult } from "../item/type/DamageRollResult.js";

export class DamageRollChatBuilder extends ChatBuilder {
   static template = "systems/fantastic-depths/templates/chat/damage-roll.hbs";

   async getRollContent(roll, _mdata) {
      return roll.render();
   }

   async createChatMessage(): Promise<void> {
      const { context, mdata, roll, options, digest } = this.data;
      const rolls = [roll];
      const rollContent = await this.getRollContent(roll, mdata);

      // Get the actor and user names
      const damagerName = context.name; // Actor name (e.g., character name)
      const userName = game.users.current.name; // User name (e.g., player name)
      // Determine rollMode (use mdata.rollmode if provided, fallback to default)
      const rollMode = mdata.rollmode || CodeMigrate.getRollModeSetting();

      // Prepare data for the chat template, including the message ID
      const renderData = {
         rollContent,
         mdata,
         damagerName,
         userName,
         resultString: options.resultString,
         damage: options.damage,
         showApplyDamage: options.showApplyDamage,
         attackName: options.attackName,
         digest
      };

      // Render the content using the template, now with messageId
      const content = await CodeMigrate.RenderTemplate(this.template, renderData);
      // Foundry ObjectField._cast replaces non-plain objects (e.g. DOMStringMap from
      // element.dataset) with {}. Copy into a plain object so damagetype/type survive.
      const chatMessageData = this.getChatMessageData({
         content, rolls, rollMode,
         [`flags.${game.system.id}.attackdata`]: {
            mdata: { ...mdata },
            damage: options.damage
         }
      });
      await ChatMessage.create(chatMessageData);
   }

   /**
    * Click event handler for damage/heal roll buttons.
    * @param {any} event
    **/
   static async clickDamageRoll(event) {
      const element = event.currentTarget;
      const dataset = element.dataset;

      // Custom behavior for damage rolls      
      if (dataset.type === "damage" || dataset.type === "heal") {
         event.preventDefault(); // Prevent the default behavior
         event.stopPropagation(); // Stop other handlers from triggering the event

         await DamageRollChatBuilder.handleDamageRoll(event, dataset);
      }
   }

   /**
    * Handles the damage/heal roll
    * @param {any} ev
    * @param {any} dataset
    **/
   static async handleDamageRoll(ev, dataset) {
      const { weaponuuid, ammouuid, attacktype, damagetype, targetweapontype, targetuuid, owneruuid } = dataset;
      const ammoItem = ammouuid ? await fromUuid(ammouuid) : undefined;
      const targetToken = targetuuid ? await fromUuid(targetuuid) : undefined;
      const damagerItem = weaponuuid ? await fromUuid(weaponuuid) : null;
      if (!damagerItem) {
         ui.notifications.warn(game.i18n.format("FADE.notification.missingItem", { type: weaponuuid || "weaponuuid" }));
         console.warn("DamageRollChatBuilder: fromUuid failed for weaponuuid", weaponuuid);
         return;
      }
      const damager = owneruuid ? await fromUuid(owneruuid) : undefined;
      const damagerName = damager?.name;
      const damagerToken = damager?.actor ? damager : damagerItem.actor?.currentActiveToken;
      let rolling = true;
      let dialogResp = null;
      const isHeal = damagetype === "heal";
      let damageRoll: DamageRollResult = null;
      const otherDamageTypes = ["magic", "heal", "hull", "fall", "corrosive"];

      if (damagerItem.type === "weapon") {// weaponDamageTypes.includes(dataset.damagetype)) {
         damageRoll = damagerItem.getDamageRoll(attacktype, null, targetweapontype, targetToken, ammoItem);
      } 
      // Why was this checking the damagetype?
      else {// if (otherDamageTypes.includes(dataset.damagetype)) {
         damageRoll = damagerItem.getDamageRoll();
      }

      if (damageRoll) {
         dialogResp = await DialogFactory({
            dialog: "generic",
            label: isHeal ? "Heal" : "Damage",
            formula: damageRoll.damageFormula,
            editFormula: game.user.isGM
         }, damagerItem);
         rolling = dialogResp != null;

         if (damagerItem.type === "weapon") {
            damageRoll = damagerItem.getDamageRoll(attacktype, dialogResp, targetweapontype, targetToken, ammoItem);
         } else if (otherDamageTypes.includes(dataset.damagetype)) {
            damageRoll = damagerItem.getDamageRoll(dialogResp);
         }

         if (rolling === true) {
            const formula = dialogResp?.formula?.length > 0 ? dialogResp.formula : damageRoll.damageFormula;
            const rollContext = { ...damagerItem.getRollData(), ...dialogResp || {} };
            const roll = new Roll(formula, rollContext);
            await roll.evaluate();
            const damage = Math.max(roll.total, 0);
            const attackName = damagerItem.knownName;
            const descData = {
               attacker: damagerName,
               weapon: attackName,
               damage
            };
            const resultString = isHeal ? game.i18n.format("FADE.Chat.healFlavor", descData) : game.i18n.format("FADE.Chat.damageFlavor2", descData);
            dataset.desc = dataset.desc ? dataset.desc : resultString;

            const chatData = {
               context: damager,
               // Plain object copy — see createChatMessage note on DOMStringMap / ObjectField.
               mdata: { ...dataset },
               roll,
               digest: damageRoll.digest
            };
            const options = {
               damage,
               resultString,
               attackName,
            };
            const builder = new DamageRollChatBuilder(chatData, options);
            await builder.createChatMessage();

            Hooks.call("fadeDamageRoll", {
               tokenUuid: damagerToken?.uuid,
               actorUuid: damager.actor?.uuid ?? damager.uuid,
               itemUuid: weaponuuid,
               target: targetToken?.uuid
            });
         }
      }
   }

   /**
    * Click event handler for apply damage/heal buttons.
    * @param {any} ev
    */
   static async clickApplyDamage(ev) {
      const element = ev.currentTarget;
      const dataset = element.dataset;
      const weapon = await fromUuid(dataset.weaponuuid);
      const selected = Array.from(canvas.tokens.controlled);
      const targeted = Array.from(game.user.targets);
      let applyTo = [];
      let hasTarget = targeted.length > 0;
      let hasSelected = selected.length > 0;
      let isCanceled = false;

      if (hasTarget && hasSelected) {
         const dialogResp = await DialogFactory({
            dialog: "yesno",
            title: game.i18n.localize("FADE.dialog.applyToPrompt"),
            content: game.i18n.localize("FADE.dialog.applyToPrompt"),
            yesLabel: game.i18n.localize("FADE.dialog.targeted"),
            noLabel: game.i18n.localize("FADE.dialog.selected"),
            defaultChoice: "yes"
         });

         if (dialogResp?.resp?.result == undefined) {
            isCanceled = true;
         } else if (dialogResp?.resp?.result === true) {
            hasSelected = false;
         } else if (dialogResp?.resp?.result === false) {
            hasTarget = false;
         }
      }

      if (isCanceled === true) {
         // do nothing.
      } else if (hasTarget) {
         applyTo = targeted;
      } else if (hasSelected) {
         applyTo = selected;
      } else {
         ui.notifications.warn(game.i18n.localize("FADE.notification.noTokenWarning"));
      }

      // Ensure we have a target ID
      if (applyTo.length > 0) {
         let delta = parseInt(dataset.amount, 10);
         for (const target of applyTo) {
            if (target.actor.isOwner === true) {
               // If not restoring HP
               if (dataset.damagetype != "heal") {
                  // Convert positive damage to delta of negative HP.
                  delta = -Math.abs(delta);
               } else {
                  delta = Math.abs(delta);
               }
               const dmgSys = game.fade.registry.getSystem("damageSystem");
               dmgSys.ApplyDamage(target.actor, delta, dataset.damagetype, dataset.attacktype, weapon);
            }
         }
      }
   }
} 