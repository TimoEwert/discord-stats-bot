// managers/useroftheweek.js
const fs = require('fs');
const path = require('path');
const { pool } = require('../database');
const cron = require('node-cron');
const { EmbedBuilder, AttachmentBuilder } = require('discord.js');

const DATA_FILE = path.join(__dirname, '../data/current_king.json');
const KING_IMAGE_PATH = path.join(__dirname, '../data/könig.jpg');
const KING_EMOJI = '👑 ';
const COOLDOWN_WEEKS = 5;

const getKingChannelIds = () => {
    const raw = process.env.KING_CHANNEL_ID || '';
    return raw.split(',').map(id => id.trim()).filter(id => id.length > 0);
};

class UserOfTheWeekManager {
    constructor() {
        this.name = "UserOfTheWeekManager";
        this.ensureDataFileExists();
    }

    ensureDataFileExists() {
        const dir = path.dirname(DATA_FILE);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        if (!fs.existsSync(DATA_FILE)) {
            fs.writeFileSync(DATA_FILE, JSON.stringify({
                kingUserId: null,
                originalNickname: null,
                updatedAt: null
            }, null, 2));
        }
    }

    getKingData() {
        try {
            const raw = fs.readFileSync(DATA_FILE, 'utf8');
            return JSON.parse(raw);
        } catch (e) {
            return { kingUserId: null, originalNickname: null, updatedAt: null };
        }
    }

    saveKingData(kingUserId, originalNickname) {
        const data = {
            kingUserId,
            originalNickname,
            updatedAt: new Date().toISOString()
        };
        fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
    }

    async ensureCooldownTable() {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS king_cooldowns (
                user_id VARCHAR(32) PRIMARY KEY,
                crowned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                blocked_until TIMESTAMPTZ NOT NULL
            )
        `);
    }

    async recordKingCooldown(userId) {
        await pool.query(
            `INSERT INTO king_cooldowns (user_id, crowned_at, blocked_until)
             VALUES ($1, NOW(), NOW() + ($2 || ' weeks')::INTERVAL)
             ON CONFLICT (user_id)
             DO UPDATE SET
                 crowned_at = NOW(),
                 blocked_until = NOW() + ($2 || ' weeks')::INTERVAL`,
            [userId, COOLDOWN_WEEKS]
        );
    }

    initCron(client) {
        cron.schedule('50 23 * * 0', async () => {
            console.log('⏰ [CRON] Starte Auswertung des Königs der Woche...');
            const guild = client.guilds.cache.first();
            if (guild) {
                await this.updateKingOfWeek(guild, client);
            } else {
                console.error('❌ [UserOfTheWeekManager] Keine Gilde für den Cronjob gefunden.');
            }
        });
        console.log('✅ [UserOfTheWeekManager] Wöchentlicher Cronjob (Sonntag 23:50 Uhr) wurde erfolgreich registriert.');
    }

    async updateKingOfWeek(guild, client = null) {
        try {
            await pool.query("SET client_encoding = 'UTF8'");
            await this.ensureCooldownTable();

            const discordClient = client || guild.client;

            // 1. Aktivsten User ermitteln, der aktuell nicht für 5 Wochen gesperrt ist
            let res = await pool.query(`
                SELECT uts.user_id, SUM(uts.total_minutes) AS total_mins
                FROM user_time_stats uts
                WHERE uts.year = EXTRACT(YEAR FROM CURRENT_TIMESTAMP)
                  AND uts.calendar_week = EXTRACT(WEEK FROM CURRENT_TIMESTAMP)
                  AND NOT EXISTS (
                      SELECT 1
                      FROM king_cooldowns kc
                      WHERE kc.user_id = uts.user_id
                        AND kc.blocked_until > CURRENT_TIMESTAMP
                  )
                GROUP BY uts.user_id
                ORDER BY total_mins DESC
                LIMIT 1
            `);

            // Fallback: Falls alle aktiven User dieser Woche noch im 5-Wochen-Cooldown sind
            if (res.rows.length === 0) {
                console.log(`⚠️ [UserOfTheWeekManager] Alle aktiven User sind noch für ${COOLDOWN_WEEKS} Wochen gesperrt – prüfe Fallback ohne Sperre...`);
                res = await pool.query(`
                    SELECT user_id, SUM(total_minutes) AS total_mins
                    FROM user_time_stats
                    WHERE year = EXTRACT(YEAR FROM CURRENT_TIMESTAMP)
                      AND calendar_week = EXTRACT(WEEK FROM CURRENT_TIMESTAMP)
                    GROUP BY user_id
                    ORDER BY total_mins DESC
                    LIMIT 1
                `);
            }

            if (res.rows.length === 0) {
                console.log('⚠️ [UserOfTheWeekManager] Keine Sprachzeitdaten für diese Woche vorhanden.');
                return false;
            }

            const newKingId = res.rows[0].user_id;
            const currentKingData = this.getKingData();

            // 2. Alten König entthronen (falls es einen Wechsel gibt)
            if (currentKingData.kingUserId && currentKingData.kingUserId !== newKingId) {
                const oldMember = await guild.members.fetch(currentKingData.kingUserId).catch(() => null);
                if (oldMember) {
                    try {
                        const restoredName = currentKingData.originalNickname || oldMember.displayName.replace(/^👑\s*/, '').trim();
                        await oldMember.setNickname(restoredName);
                        console.log(`🗡️ [UserOfTheWeekManager] Entthront: ${oldMember.user.tag} -> "${restoredName}"`);
                    } catch (err) {
                        console.error(`❌ [UserOfTheWeekManager] Konnte Nickname von altem König nicht zurücksetzen:`, err.message);
                    }
                }
            }

            // 3. Neuen König holen & krönen
            const newMember = await guild.members.fetch(newKingId).catch(() => null);
            if (!newMember) {
                console.error(`❌ [UserOfTheWeekManager] Neuer König ID ${newKingId} nicht auf dem Server gefunden.`);
                return false;
            }

            const currentDisplayName = newMember.nickname || newMember.user.username;
            const cleanOriginalNick = currentDisplayName.replace(/^👑\s*/, '').trim();
            const originalNick = currentKingData.kingUserId === newKingId
                ? (currentKingData.originalNickname || cleanOriginalNick)
                : cleanOriginalNick;

            const crownedNick = `${KING_EMOJI}${originalNick}`;

            if (currentDisplayName !== crownedNick) {
                try {
                    await newMember.setNickname(crownedNick);
                    console.log(`👑 [UserOfTheWeekManager] Gekrönt: ${newMember.user.tag} -> "${crownedNick}"`);
                } catch (err) {
                    console.error(`❌ [UserOfTheWeekManager] Konnte Nickname für neuen König nicht ändern (Rechte prüfen):`, err.message);
                }
            } else {
                console.log(`👑 [UserOfTheWeekManager] User <@${newKingId}> trägt bereits die Krone.`);
            }

            this.saveKingData(newKingId, originalNick);

            // 4. 5-Wochen-Sperre in PostgreSQL speichern
            await this.recordKingCooldown(newKingId);
            console.log(`⏳ [UserOfTheWeekManager] User ${newKingId} für ${COOLDOWN_WEEKS} Wochen für die Königswahl gesperrt.`);

            // 5. KRÖNUNGS-NACHRICHT AN KING_CHANNEL_ID SENDEN
            const channelIds = getKingChannelIds();
            for (const channelId of channelIds) {
                const channel = await discordClient.channels.fetch(channelId).catch(() => null);
                if (channel) {
                    const embed = new EmbedBuilder()
                        .setColor(0xFFD700)
                        .setTitle('👑 KÖNIG DER WOCHE 👑')
                        .setDescription(`Es wurde ein König gekrönt, <@${newKingId}> hat die meiste Zeit im Discord verbracht, danke für deine Teilnahme an Aries 💪 mach weiter so 😉`)
                        .setTimestamp();

                    let files = [];
                    if (fs.existsSync(KING_IMAGE_PATH)) {
                        const attachment = new AttachmentBuilder(KING_IMAGE_PATH, { name: 'könig.jpg' });
                        embed.setImage('attachment://könig.jpg');
                        files.push(attachment);
                    }

                    await channel.send({ embeds: [embed], files: files }).catch(err => {
                        console.error(`❌ [UserOfTheWeekManager] Konnte König-Ankündigung in Channel ${channelId} nicht senden:`, err);
                    });
                }
            }

            // 6. DATENBANK FÜR DIE NEUE WOCHE LEEREN
            await pool.query("DELETE FROM voice_sessions");
            console.log('🧹 [UserOfTheWeekManager] Tabelle voice_sessions wurde erfolgreich geleert.');

            return { newKingId, originalNick, crownedNick };

        } catch (err) {
            console.error('❌ [UserOfTheWeekManager] Fehler beim Aktualisieren des Königs der Woche:', err);
            return false;
        }
    }
}

module.exports = new UserOfTheWeekManager();
