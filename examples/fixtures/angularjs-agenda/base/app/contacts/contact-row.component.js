angular.module("agenda").component("contactRow", {
  bindings: { contact: "<", onOpen: "&" },
  template: '<a class="contact" data-testid="contact-row" ng-click="$ctrl.onOpen({ contact: $ctrl.contact })">{{ $ctrl.contact.name }}</a>'
});
