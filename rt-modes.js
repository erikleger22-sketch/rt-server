'use strict';

const crypto = require('crypto');

module.exports = function attachRealTournamentModes(io) {
  const net = io.of('/rt');
  const rooms = new Map();

  const MODES = new Set([
    'classic', 'extraction', 'infiltrator', 'outbreak', 'audio'
  ]);

  const DURATION = 15 * 60 * 1000;
  const RANGE = 25;
  const FRESHNESS = 20000;
  const MAX_ACCURACY = 30;

  function fail(message) {
    throw new Error(message);
  }

  function point(value) {
    if (!value ||
        typeof value.lat !== 'number' ||
        typeof value.lng !== 'number' ||
        !Number.isFinite(value.lat) ||
        !Number.isFinite(value.lng) ||
        Math.abs(value.lat) > 90 ||
        Math.abs(value.lng) > 180) {
      fail('Coordonnees GPS invalides.');
    }
    return { lat: value.lat, lng: value.lng };
  }

  function distance(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;

    const x =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(dLng / 2) ** 2;

    return 6371000 * 2 *
      Math.asin(Math.sqrt(Math.max(0, Math.min(1, x))));
  }

  function bearing(a, b) {
    const rad = Math.PI / 180;
    const delta = (b.lng - a.lng) * rad;

    const y = Math.sin(delta) * Math.cos(b.lat * rad);
    const x =
      Math.cos(a.lat * rad) * Math.sin(b.lat * rad) -
      Math.sin(a.lat * rad) *
      Math.cos(b.lat * rad) * Math.cos(delta);

    return (Math.atan2(y, x) / rad + 360) % 360;
  }

  function fresh(player) {
    return player.pos &&
      Date.now() - player.updatedAt <= FRESHNESS &&
      player.accuracy <= MAX_ACCURACY;
  }

  function requireGps(player) {
    if (!fresh(player)) {
      fail('GPS trop ancien ou imprecis. Attends un meilleur signal.');
    }
  }

  function nameOf(value) {
    const name = String(value || '').trim().slice(0, 24);
    if (!name) fail('Pseudo obligatoire.');
    return name;
  }

  function getMembership(socket) {
    const room = rooms.get(socket.data.rtCode);
    const player = room && room.players.get(socket.id);

    if (!room || !player) fail('Rejoins un salon.');
    return { room, player };
  }

  function active(socket) {
    const result = getMembership(socket);
    if (result.room.status !== 'running') {
      fail('Aucune partie en cours.');
    }
    if (result.player.captured) {
      fail('Tu es capture.');
    }
    return result;
  }

  function requireHost(room, player) {
    if (room.hostId !== player.id) {
      fail('Action reservee a l hote.');
    }
  }

  function loyalRunners(room) {
    return [...room.players.values()].filter(
      p => p.role === 'RUNNER' &&
           !p.captured &&
           p.id !== room.traitorId
    );
  }

  function snapshot(room, recipient) {
    const now = Date.now();

    return {
      code: room.code,
      mode: room.mode,
      status: room.status,
      hostId: room.hostId,
      selfId: recipient.id,
      serverTime: now,
      startAt: room.startAt,
      endAt: room.endAt,
      winner: room.winner,
      reason: room.reason,

      headphonesRequired: room.mode === 'audio',

      // Le role secret est envoye uniquement a son proprietaire.
      secretRole:
        room.mode === 'infiltrator' && room.status !== 'waiting'
          ? (room.traitorId === recipient.id ? 'TRAITOR' : 'LOYAL')
          : null,

      // Aucune position de joueur dans la liste publique.
      players: [...room.players.values()].map(p => ({
        id: p.id,
        name: p.name,
        role: p.role,
        captured: p.captured
      })),

      nextRadarAt: room.status === 'running'
        ? room.nextRadarAt
        : null,

      extraction: room.mode === 'extraction' ? {
        pickup: room.pickup,
        exit: room.exit,
        carrierId: room.carrierId,
        opensAt: room.endAt ? room.endAt - 5 * 60 * 1000 : null,
        open: room.status === 'running' &&
              now >= room.endAt - 5 * 60 * 1000
      } : null,

      vote: room.vote ? {
        targetId: room.vote.targetId,
        eligibleIds: room.vote.eligibleIds,
        endsAt: room.vote.endsAt
      } : null
    };
  }

  function broadcast(room) {
    for (const player of room.players.values()) {
      net.to(player.id).emit('rt_state', snapshot(room, player));
    }
  }

  function notice(room, message) {
    net.to(room.code).emit('rt_notice', { message });
  }

  function finish(room, winner, reason) {
    if (room.status !== 'running') return;

    room.status = 'finished';
    room.winner = winner;
    room.reason = reason;
    room.vote = null;
    room.handoff = null;

    broadcast(room);
    notice(room, reason);
  }

  function checkVictory(room) {
    if (room.status !== 'running') return;

    if (loyalRunners(room).length === 0) {
      finish(
        room,
        'HUNTERS',
        room.mode === 'outbreak'
          ? 'Tous les survivants ont ete contamines.'
          : 'Tous les coureurs fideles ont ete captures.'
      );
    }
  }

  function dropCase(room, player) {
    if (room.carrierId !== player.id) return;

    if (player.pos) room.pickup = { ...player.pos };
    room.carrierId = null;
    room.handoff = null;
  }

  function radar(room, onlyCarrier = false) {
    const targets = [...room.players.values()]
      .filter(p =>
        p.role === 'RUNNER' &&
        !p.captured &&
        fresh(p) &&
        (!onlyCarrier || p.id === room.carrierId)
      )
      .map(p => ({
        id: p.id,
        name: p.name,
        lat: p.pos.lat,
        lng: p.pos.lng
      }));

    for (const hunter of room.players.values()) {
      if (hunter.role !== 'HUNTER' || hunter.captured) continue;

      net.to(hunter.id).emit('rt_radar', {
        targets,
        expiresAt: Date.now() + 8000,
        kind: onlyCarrier ? 'CARRIER' : 'NORMAL'
      });
    }
  }

  function resolveVote(room) {
    const vote = room.vote;
    if (!vote) return;

    const yes = [...vote.ballots.values()].filter(Boolean).length;
    const needed = Math.floor(vote.eligibleIds.length / 2) + 1;

    room.vote = null;

    if (yes >= needed) {
      const target = room.players.get(vote.targetId);

      if (target && !target.captured) {
        target.captured = true;
        dropCase(room, target);

        notice(
          room,
          target.id === room.traitorId
            ? `${target.name} etait le traitre. Il est neutralise.`
            : `${target.name} etait fidele. Il est elimine par le vote.`
        );
      }
    } else {
      notice(room, 'Vote termine sans exclusion.');
    }

    checkVictory(room);
    broadcast(room);
  }

  function leave(socket) {
    const room = rooms.get(socket.data.rtCode);
    socket.data.rtCode = null;

    if (!room) return;

    const player = room.players.get(socket.id);
    socket.leave(room.code);

    if (!player) return;

    dropCase(room, player);
    room.players.delete(socket.id);

    if (room.players.size === 0) {
      rooms.delete(room.code);
      return;
    }

    if (room.hostId === player.id) {
      room.hostId = room.players.keys().next().value;
    }

    // Premiere version : annulation plutot qu'une fausse victoire
    // provoquee par une coupure reseau.
    if (room.status === 'running') {
      finish(
        room,
        null,
        'Partie annulee : un joueur est deconnecte. Relancez depuis le salon.'
      );
    } else {
      broadcast(room);
    }
  }

  net.on('connection', socket => {
    // Toutes les actions renvoient {ok:true} ou {ok:false,error:...}.
    function action(event, handler) {
      socket.on(event, (payload, acknowledge) => {
        const reply = typeof acknowledge === 'function'
          ? acknowledge
          : () => {};

        try {
          const result = handler(payload || {});
          reply({ ok: true, ...(result || {}) });
        } catch (error) {
          reply({ ok: false, error: error.message });
        }
      });
    }

    function addPlayer(room, data, host) {
      const role = host ? 'HUNTER' : 'RUNNER';
      const player = {
        id: socket.id,
        name: nameOf(data.name),
        role,
        captured: false,
        pos: null,
        accuracy: Infinity,
        updatedAt: 0,
        signalAt: 0,
        captureAt: 0
      };

      room.players.set(player.id, player);
      socket.data.rtCode = room.code;
      socket.join(room.code);
      broadcast(room);

      return { code: room.code, selfId: player.id };
    }

    action('rt_create', data => {
      if (socket.data.rtCode) fail('Quitte ton salon actuel.');
      if (!MODES.has(data.mode)) fail('Mode inconnu.');
      nameOf(data.name);
      if (rooms.size >= 200) fail('Serveur temporairement complet.');

      let code;
      do {
        code = crypto.randomBytes(4).toString('hex').toUpperCase();
      } while (rooms.has(code));

      const room = {
        code,
        mode: data.mode,
        hostId: socket.id,
        players: new Map(),
        status: 'waiting',
        startAt: null,
        endAt: null,
        winner: null,
        reason: null,
        traitorId: null,
        pickup: null,
        exit: null,
        carrierId: null,
        handoff: null,
        vote: null,
        voteAllowedAt: 0,
        nextRadarAt: 0,
        nextCarrierRadarAt: 0
      };

      rooms.set(code, room);
      return addPlayer(room, data, true);
    });

    action('rt_join', data => {
      if (socket.data.rtCode) fail('Quitte ton salon actuel.');

      const code = String(data.code || '').trim().toUpperCase();
      const room = rooms.get(code);

      if (!room) fail('Salon introuvable. Verifie le code.');
      if (room.status === 'running') fail('La partie a deja commence.');
      if (room.players.size >= 16) fail('Salon complet.');

      return addPlayer(room, data, false);
    });

    action('rt_leave', () => {
      leave(socket);
    });

    action('rt_mode', data => {
      const { room, player } = getMembership(socket);
      requireHost(room, player);

      if (room.status === 'running') fail('Partie deja en cours.');
      if (!MODES.has(data.mode)) fail('Mode inconnu.');

      room.mode = data.mode;
      room.status = 'waiting';
      broadcast(room);
    });

    action('rt_location', data => {
      const { player } = getMembership(socket);
      const position = point(data);

      if (typeof data.accuracy !== 'number' ||
          !Number.isFinite(data.accuracy) ||
          data.accuracy < 0) {
        fail('Precision GPS obligatoire.');
      }

      // Limite les mises a jour traitees a deux par seconde.
      if (Date.now() - player.updatedAt < 500) return;

      player.pos = position;
      player.accuracy = data.accuracy;
      player.updatedAt = Date.now();
    });

    action('rt_start', data => {
      const { room, player } = getMembership(socket);
      requireHost(room, player);

      if (room.status === 'running') fail('Partie deja en cours.');

      const minimum = room.mode === 'infiltrator' ? 5 : 2;
      if (room.players.size < minimum) {
        fail(`Il faut au moins ${minimum} joueurs.`);
      }

      for (const p of room.players.values()) requireGps(p);

      let pickup = null;
      let exit = null;

      if (room.mode === 'extraction') {
        if (data.safePointsConfirmed !== true) {
          fail('L hote doit valider deux lieux accessibles et autorises.');
        }

        pickup = point(data.pickup);
        exit = point(data.exit);

        if (distance(player.pos, pickup) > 1000 ||
            distance(player.pos, exit) > 1000 ||
            distance(pickup, exit) < 50) {
          fail('Points a moins de 1 km de l hote et espaces d au moins 50 m.');
        }
      }

      for (const p of room.players.values()) {
        p.role = p.id === room.hostId ? 'HUNTER' : 'RUNNER';
        p.captured = false;
        p.signalAt = 0;
        p.captureAt = 0;
      }

      const runners = [...room.players.values()]
        .filter(p => p.role === 'RUNNER');

      room.traitorId = room.mode === 'infiltrator'
        ? runners[crypto.randomInt(runners.length)].id
        : null;

      room.status = 'running';
      room.startAt = Date.now();
      room.endAt = room.startAt + DURATION;
      room.nextRadarAt = room.startAt + 60000;
      room.nextCarrierRadarAt = room.startAt + 30000;
      room.winner = null;
      room.reason = null;
      room.pickup = pickup;
      room.exit = exit;
      room.carrierId = null;
      room.handoff = null;
      room.vote = null;
      room.voteAllowedAt = 0;

      broadcast(room);
      notice(room, 'La partie commence !');
    });

    action('rt_capture', () => {
      const { room, player } = active(socket);

      if (player.role !== 'HUNTER') fail('Reserve au chasseur.');
      requireGps(player);

      if (Date.now() - player.captureAt < 2000) {
        fail('Attends deux secondes entre les tentatives.');
      }
      player.captureAt = Date.now();

      const targets = [...room.players.values()]
        .filter(p =>
          p.role === 'RUNNER' && !p.captured && fresh(p)
        )
        .map(p => ({ player: p, distance: distance(player.pos, p.pos) }))
        .filter(item => item.distance <= RANGE)
        .sort((a, b) => a.distance - b.distance);

      if (!targets.length) fail('Aucune cible a portee avec un GPS valide.');

      const target = targets[0].player;
      dropCase(room, target);

      if (room.mode === 'outbreak') {
        target.role = 'HUNTER';
        notice(room, `${target.name} rejoint la horde !`);
      } else {
        target.captured = true;
        notice(room, `${target.name} est capture.`);
      }

      checkVictory(room);
      broadcast(room);

      return { capturedId: target.id };
    });

    action('rt_pickup', () => {
      const { room, player } = active(socket);

      if (room.mode !== 'extraction') fail('Mode Extraction requis.');
      if (player.role !== 'RUNNER') fail('Reserve aux coureurs.');
      if (room.carrierId) fail('La valise est deja portee.');

      requireGps(player);

      if (distance(player.pos, room.pickup) > RANGE) {
        fail('Approche-toi de la valise : moins de 25 m.');
      }

      room.carrierId = player.id;
      broadcast(room);
      notice(room, 'La valise a ete recuperee.');
    });

    action('rt_offer_case', data => {
      const { room, player } = active(socket);

      if (room.mode !== 'extraction' || room.carrierId !== player.id) {
        fail('Tu ne portes pas la valise.');
      }

      const target = room.players.get(data.targetId);

      if (!target || target.id === player.id ||
          target.role !== 'RUNNER' || target.captured) {
        fail('Destinataire invalide.');
      }

      requireGps(player);
      requireGps(target);

      if (distance(player.pos, target.pos) > RANGE) {
        fail('Le coequipier doit etre a moins de 25 m.');
      }

      room.handoff = {
        from: player.id,
        to: target.id,
        expiresAt: Date.now() + 15000
      };

      net.to(target.id).emit('rt_case_offer', {
        fromId: player.id,
        fromName: player.name,
        expiresAt: room.handoff.expiresAt
      });
    });

    action('rt_accept_case', () => {
      const { room, player } = active(socket);
      const offer = room.handoff;
      const sender = offer && room.players.get(offer.from);

      if (room.mode !== 'extraction' ||
          !offer ||
          offer.to !== player.id ||
          offer.expiresAt < Date.now() ||
          !sender ||
          sender.captured ||
          room.carrierId !== sender.id ||
          player.role !== 'RUNNER') {
        fail('Transfert indisponible.');
      }

      requireGps(player);
      requireGps(sender);

      if (distance(player.pos, sender.pos) > RANGE) {
        fail('Vous etes trop eloignes.');
      }

      room.carrierId = player.id;
      room.handoff = null;
      broadcast(room);
    });

    action('rt_extract', () => {
      const { room, player } = active(socket);

      if (room.mode !== 'extraction' || room.carrierId !== player.id) {
        fail('Tu dois porter la valise.');
      }

      if (Date.now() < room.endAt - 5 * 60 * 1000) {
        fail('Extraction ouverte pendant les cinq dernieres minutes.');
      }

      requireGps(player);

      if (distance(player.pos, room.exit) > RANGE) {
        fail('Approche-toi du point d extraction : moins de 25 m.');
      }

      finish(room, 'RUNNERS', 'Valise extraite : victoire des coureurs !');
    });

    action('rt_traitor_signal', () => {
      const { room, player } = active(socket);

      if (room.mode !== 'infiltrator' || room.traitorId !== player.id) {
        fail('Action indisponible pour ton role.');
      }

      requireGps(player);

      if (Date.now() - player.signalAt < 60000) {
        fail('Un signal secret par minute.');
      }

      player.signalAt = Date.now();

      for (const hunter of room.players.values()) {
        if (hunter.role !== 'HUNTER') continue;

        net.to(hunter.id).emit('rt_secret_signal', {
          lat: player.pos.lat,
          lng: player.pos.lng,
          expiresAt: Date.now() + 8000
        });
      }
    });

    action('rt_vote_open', data => {
      const { room, player } = active(socket);

      if (room.mode !== 'infiltrator' || player.role !== 'RUNNER') {
        fail('Vote indisponible.');
      }

      if (room.vote || Date.now() < room.voteAllowedAt) {
        fail('Vote en cours ou delai de deux minutes non termine.');
      }

      const target = room.players.get(data.targetId);
      if (!target || target.role !== 'RUNNER' || target.captured) {
        fail('Cible de vote invalide.');
      }

      requireGps(player);

      const group = [...room.players.values()].filter(p =>
        p.role === 'RUNNER' &&
        !p.captured &&
        fresh(p) &&
        distance(player.pos, p.pos) <= RANGE
      );

      if (group.length < 3) {
        fail('Reunissez au moins trois coureurs a moins de 25 m.');
      }

      room.vote = {
        targetId: target.id,
        eligibleIds: group.map(p => p.id),
        ballots: new Map(),
        endsAt: Date.now() + 30000
      };

      room.voteAllowedAt = Date.now() + 120000;
      broadcast(room);
    });

    action('rt_vote', data => {
      const { room, player } = active(socket);
      const vote = room.vote;

      if (!vote || Date.now() >= vote.endsAt ||
          !vote.eligibleIds.includes(player.id)) {
        fail('Tu ne peux pas participer a ce vote.');
      }

      if (typeof data.yes !== 'boolean') fail('Vote invalide.');
      if (vote.ballots.has(player.id)) fail('Tu as deja vote.');

      vote.ballots.set(player.id, data.yes);

      if (vote.ballots.size === vote.eligibleIds.length) {
        resolveVote(room);
      }
    });

    socket.on('disconnect', () => leave(socket));
  });

  const clock = setInterval(() => {
    const now = Date.now();

    for (const room of rooms.values()) {
      if (room.status !== 'running') continue;

      if (now >= room.endAt) {
        finish(
          room,
          room.mode === 'extraction' ? 'HUNTERS' : 'RUNNERS',
          room.mode === 'extraction'
            ? 'Temps ecoule : la valise n a pas ete extraite.'
            : 'Temps ecoule : les coureurs survivants gagnent !'
        );
        continue;
      }

      if (room.vote && now >= room.vote.endsAt) {
        resolveVote(room);
        if (room.status !== 'running') continue;
      }

      if (now >= room.nextRadarAt) {
        radar(room);
        room.nextRadarAt = now + 60000;
        broadcast(room);
      }

      if (room.mode === 'extraction' &&
          now >= room.nextCarrierRadarAt) {
        if (room.carrierId) radar(room, true);
        room.nextCarrierRadarAt = now + 30000;
      }

      // Une alerte de menace toutes les deux secondes.
      // Elle ne diffuse pas les coordonnees des coureurs aux chasseurs.
      if (room.lastThreatAt && now - room.lastThreatAt < 2000) continue;
      room.lastThreatAt = now;

      const hunters = [...room.players.values()].filter(
        p => p.role === 'HUNTER' && !p.captured && fresh(p)
      );

      for (const runner of room.players.values()) {
        if (runner.role !== 'RUNNER' || runner.captured) continue;

        let nearest = null;

        if (fresh(runner)) {
          for (const hunter of hunters) {
            const d = distance(runner.pos, hunter.pos);
            if (d < 400 && (!nearest || d < nearest.distance)) {
              nearest = {
                distance: d,
                bearing: bearing(runner.pos, hunter.pos)
              };
            }
          }
        }

        net.to(runner.id).emit('rt_threat', {
          active: nearest !== null,
          distance: nearest ? Math.round(nearest.distance) : null,
          bearing: nearest ? Math.round(nearest.bearing) : null,
          expiresAt: now + 5000
        });
      }
    }
  }, 1000);

  clock.unref();

  console.log('Real Tournament : moteur de modes disponible sur /rt');
};
