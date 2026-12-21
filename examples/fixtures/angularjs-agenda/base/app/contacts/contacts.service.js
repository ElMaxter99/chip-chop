angular.module("agenda").factory("ContactsService", ["backend", "$resource", "API", function (backend, $resource, API) {
  var Notes = $resource(API.root + "/contacts/:contactId/notes/:id", { contactId: "@contactId", id: "@id" });
  return {
    list: function () { return backend.request("GET", "/contacts"); },
    get: function (id) { return backend.request("GET", "/contacts/" + id); },
    remove: function (contact) { return backend.request("DELETE", "/contacts/" + contact.id); },
    notes: function (id) { return Notes.query({ contactId: id }); }
  };
}]);
