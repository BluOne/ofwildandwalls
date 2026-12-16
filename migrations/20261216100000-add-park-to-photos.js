"use strict";

var dbm;
var type;
var seed;

exports.setup = function (options, seedLink) {
  dbm = options.dbmigrate;
  type = dbm.dataType;
  seed = seedLink;
};

/*
 * The national park / sanctuary a photo was taken in ("Ranthambore National
 * Park"). Optional: the photo page shows it in place of the city when set.
 */
exports.up = function (db) {
  return db.addColumn("photos", "park", {
    type: "string",
    length: 255,
    notNull: false,
  });
};

exports.down = function (db) {
  return db.removeColumn("photos", "park");
};

exports._meta = {
  version: 1,
};
